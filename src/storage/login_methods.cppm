module;
#include <algorithm>
#include <expected>
#include <initializer_list>
#include <limits>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <variant>

module lim.storage;
import :database;
import :store_internal;

namespace lim {

std::optional<std::string> normalized_email(std::string_view input) {
    const auto first = input.find_first_not_of(" \t\r\n");
    if (first == input.npos) {
        return std::nullopt;
    }
    const auto value = input.substr(first, input.find_last_not_of(" \t\r\n") - first + 1);
    const auto at = value.find('@');
    if (value.size() > 254 || at == value.npos || at == 0 || at > 64) {
        return std::nullopt;
    }
    const auto local = value.substr(0, at);
    const auto domain = value.substr(at + 1);
    constexpr std::string_view letters =
        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    constexpr std::string_view symbols = ".!#$%&'*+-/=?^_`{|}~";
    if (local.starts_with('.') || local.ends_with('.') || local.contains("..") ||
        !std::ranges::all_of(local,
                             [&](char c) { return letters.contains(c) || symbols.contains(c); }) ||
        !domain.contains('.') || domain.ends_with('.')) {
        return std::nullopt;
    }
    auto rest = domain;
    while (!rest.empty()) {
        const auto dot = rest.find('.');
        const auto label = rest.substr(0, dot);
        if (label.empty() || label.size() > 63 || label.starts_with('-') || label.ends_with('-') ||
            !std::ranges::all_of(label, [&](char c) { return c == '-' || letters.contains(c); })) {
            return std::nullopt;
        }
        if (dot == rest.npos) {
            break;
        }
        rest.remove_prefix(dot + 1);
    }
    std::string result(value);
    for (auto& c : result) {
        if (c >= 'A' && c <= 'Z') {
            c = static_cast<char>(c - 'A' + 'a');
        }
    }
    return result;
}

} // namespace lim

namespace lim::storage_detail {

Result<LoginMethods> SqlStore::login_methods(const Session& session) {
    return transact(TransactionMode::Read, [&]() -> Result<LoginMethods> {
        if (auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        auto row = db_->query(R"SQL(
            SELECT e.email, g.handle, CAST(CASE WHEN a.password_hash IS NULL THEN 0 ELSE 1 END AS BIGINT)
            FROM lim_account a LEFT JOIN lim_login_email e ON e.account = a.id
            LEFT JOIN lim_github_login g ON g.account = a.id WHERE a.id = $1
        )SQL",
                              {blob(session.account)});
        if (!row->next()) {
            return fail(Error::Unauthenticated);
        }
        return LoginMethods{text(*row, 0), text(*row, 1), row->integer(2) != 0};
    });
}

Result<void> SqlStore::replace_login_email(Id account, std::string_view email) {
    const auto canonical = email.empty() ? std::optional<std::string>("") : normalized_email(email);
    if (!canonical) {
        return fail(Error::InvalidArgument);
    }
    db_->exec("DELETE FROM lim_login_email WHERE account = $1", {blob(account)});
    if (!canonical->empty()) {
        auto row = db_->query(R"SQL(
            INSERT INTO lim_login_email(account, email) VALUES ($1, $2)
            ON CONFLICT DO NOTHING RETURNING account
        )SQL",
                              {blob(account), view(*canonical)});
        if (!row->next()) {
            return fail(Error::EmailTaken);
        }
    }
    return {};
}

Result<void> SqlStore::set_login_email(const Session& session, std::string_view email) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (auto auth = authenticate(session); !auth) {
            return auth;
        }
        if (!db_->query("SELECT 1 FROM lim_account WHERE id = $1 AND password_hash IS NOT NULL",
                        {blob(session.account)})
                 ->next()) {
            return fail(Error::InvalidArgument);
        }
        return replace_login_email(session.account, email);
    });
}

Result<std::string> SqlStore::issue_login_ticket(const LoginProof& source, SecretDigest digest,
                                                 Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<std::string> {
        constexpr Sequence lifetime = 300;
        if (now < 0 || now > std::numeric_limits<Sequence>::max() - lifetime ||
            (source.account
                 ? !source.issuer.empty() || source.subject != 0
                 : source.issuer.empty() || source.subject <= 0 || source.handle.empty())) {
            return fail(Error::InvalidArgument);
        }
        db_->exec("DELETE FROM lim_login_ticket WHERE expires <= $1", {now});
        const auto account = source.account.value_or(Id{});
        if (source.account) {
            db_->exec(R"SQL(
                INSERT INTO lim_login_ticket(digest, account, issuer, subject, handle, expires)
                VALUES ($1, $2, '', 0, '', $3)
            )SQL",
                      {blob(digest), blob(account), now + lifetime});
        } else {
            db_->exec(R"SQL(
                INSERT INTO lim_login_ticket(digest, account, issuer, subject, handle, expires)
                VALUES ($1, NULL, $2, $3, $4, $5)
            )SQL",
                      {blob(digest), view(source.issuer), source.subject, view(source.handle),
                       now + lifetime});
        }
        auto row = source.account ? db_->query("SELECT username FROM lim_account WHERE id = $1",
                                               {blob(account)})
                                  : db_->query(R"SQL(
                SELECT a.username FROM lim_github_login g JOIN lim_account a ON a.id = g.account
                WHERE g.issuer = $1 AND g.subject = $2
              )SQL",
                                               {view(source.issuer), source.subject});
        return row->next() ? text(*row, 0) : std::string{};
    });
}

Result<LoginProof> SqlStore::consume_login_ticket(SecretDigest digest, std::string_view issuer,
                                                  Sequence now) {
    auto row = db_->query(R"SQL(
        DELETE FROM lim_login_ticket WHERE digest = $1 AND expires > $2 AND (issuer = '' OR issuer = $3)
        RETURNING account, issuer, subject, handle
    )SQL",
                          {blob(digest), now, issuer});
    if (!row->next()) {
        return fail(Error::LoginTicketExpired);
    }
    return LoginProof{optional_id(row->bytes(0)), text(*row, 1), row->integer(2), text(*row, 3)};
}

Result<void> SqlStore::attach_github(Id account, const LoginProof& proof) {
    auto row = db_->query(R"SQL(
        INSERT INTO lim_github_login(issuer, subject, handle, account) VALUES ($1, $2, $3, $4)
        ON CONFLICT DO NOTHING RETURNING account
    )SQL",
                          {view(proof.issuer), proof.subject, view(proof.handle), blob(account)});
    if (!row->next() && !db_->query(R"SQL(
            SELECT 1 FROM lim_github_login WHERE issuer = $1 AND subject = $2 AND account = $3
        )SQL",
                                    {view(proof.issuer), proof.subject, blob(account)})
                             ->next()) {
        return fail(Error::IdentityInUse);
    }
    return {};
}

Result<AuthContext> SqlStore::login_with_ticket(SecretDigest digest, std::string_view issuer,
                                                Id new_account, std::string_view username,
                                                const DeviceLogin& grant) {
    return transact(TransactionMode::Write, [&]() -> Result<AuthContext> {
        const auto proof = consume_login_ticket(digest, issuer, grant.now);
        if (!proof) {
            return std::unexpected(proof.error());
        }
        Id account;
        if (proof->account) {
            account = *proof->account;
        } else {
            auto row = db_->query(R"SQL(
                UPDATE lim_github_login SET handle = $3 WHERE issuer = $1 AND subject = $2 RETURNING account
            )SQL",
                                  {view(proof->issuer), proof->subject, view(proof->handle)});
            if (row->next()) {
                account = decode_id(row->bytes(0));
            } else {
                row.reset();
                if (username.empty()) {
                    return fail(Error::InvalidArgument);
                }
                account = new_account;
                auto added = insert_account(account, username, username, {}, grant.now);
                if (!added) {
                    return std::unexpected(added.error());
                }
                if (auto linked = attach_github(account, *proof); !linked) {
                    return std::unexpected(linked.error());
                }
            }
        }
        return insert_login(grant.login, account, grant.device, grant.device_name, grant.credential,
                            grant.access, grant.refresh, grant.now, grant.access_expires,
                            grant.refresh_expires);
    });
}

Result<void> SqlStore::link_github(const Session& session, SecretDigest digest,
                                   std::string_view issuer, Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (auto auth = authenticate(session); !auth) {
            return auth;
        }
        const auto proof = consume_login_ticket(digest, issuer, now);
        if (!proof) {
            return std::unexpected(proof.error());
        }
        if (proof->account) {
            return fail(Error::InvalidArgument);
        }
        return attach_github(session.account, *proof);
    });
}

Result<void> SqlStore::unlink_github(const Session& session) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (auto auth = authenticate(session); !auth) {
            return auth;
        }
        if (!db_->query("SELECT 1 FROM lim_account WHERE id = $1 AND password_hash IS NOT NULL",
                        {blob(session.account)})
                 ->next()) {
            return fail(Error::InvalidArgument);
        }
        db_->exec("DELETE FROM lim_github_login WHERE account = $1", {blob(session.account)});
        return {};
    });
}

} // namespace lim::storage_detail
