module;
#include <algorithm>
#include <expected>
#include <initializer_list>
#include <memory>
#include <optional>
#include <ranges>
#include <span>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

module lim.storage;
import :store_internal;
import :database;

namespace lim::storage_detail {

Result<void> SqlStore::verify_generation(Id generation) {
    auto rows = db_->query("SELECT generation FROM lim_metadata WHERE singleton = 1", {});
    if (!rows->next()) {
        throw DatabaseError{};
    }
    if (decode_id(rows->bytes(0)) != generation) {
        return fail(Error::RecoveryRequired);
    }
    return {};
}

Result<void> authenticate_row(Rows& rows, const Session& session) {
    if (!rows.next() || !std::ranges::equal(rows.bytes(0), session.account.bytes) ||
        !std::ranges::equal(rows.bytes(1), session.credential.bytes)) {
        return fail(Error::Unauthenticated);
    }
    if (rows.integer(2) != 0) {
        return fail(Error::DeviceRevoked);
    }
    if (decode_id(rows.bytes(3)) != session.generation) {
        return fail(Error::RecoveryRequired);
    }
    return {};
}

Result<void> SqlStore::authenticate(const Session& session) {
    auto rows = db_->query(R"SQL(
        SELECT d.account, d.credential, d.revoked, g.generation
        FROM lim_device d LEFT JOIN lim_metadata g ON g.singleton = 1
        WHERE d.id = $1
    )SQL",
                           {blob(session.device)});
    return authenticate_row(*rows, session);
}

Result<void> SqlStore::check_generation(Id generation) {
    return transact(TransactionMode::Read, [&] { return verify_generation(generation); });
}

Result<void> SqlStore::check_session(const Session& session) {
    return transact(TransactionMode::Read, [&] { return authenticate(session); });
}

Result<void> SqlStore::register_device(const Session& session) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (auto generation = verify_generation(session.generation); !generation) {
            return generation;
        }
        db_->exec(R"SQL(
            INSERT INTO lim_account(id, display_name) VALUES ($1, '预配置账号')
            ON CONFLICT DO NOTHING
        )SQL",
                  {blob(session.account)});
        db_->exec(R"SQL(
            INSERT INTO lim_device(id, account, credential, name) VALUES ($1, $2, $3, '预配置设备')
            ON CONFLICT DO NOTHING
        )SQL",
                  {blob(session.device), blob(session.account), blob(session.credential)});
        return authenticate(session);
    });
}

Result<void> SqlStore::revoke_device_access(Id device, std::optional<Id> account) {
    if (device == kSystemDevice) {
        return fail(Error::NotFoundOrForbidden);
    }
    auto rows = db_->query("SELECT account, revoked FROM lim_device WHERE id = $1", {blob(device)});
    if (!rows->next()) {
        return fail(Error::NotFoundOrForbidden);
    }
    const auto owner = decode_id(rows->bytes(0));
    if (account && owner != *account) {
        return fail(Error::NotFoundOrForbidden);
    }
    const bool already_revoked = rows->integer(1) != 0;
    rows.reset();
    if (!already_revoked) {
        db_->exec("UPDATE lim_device SET revoked = 1 WHERE id = $1", {blob(device)});
        db_->exec(R"SQL(
            UPDATE lim_conversation SET rekey_required = 1
            WHERE profile = 'mls' AND rekey_required = 0 AND (
                id IN (SELECT conversation FROM lim_account_member WHERE account = $2) OR
                id IN (SELECT conversation FROM lim_member WHERE device = $1)
            )
        )SQL",
                  {blob(device), blob(owner)});
    }
    // Preserve revoked MLS leaves until a Commit removes their keys from the roster.
    db_->exec(R"SQL(
        DELETE FROM lim_member WHERE device = $1 AND conversation IN (
            SELECT id FROM lim_conversation WHERE profile = 'host'
        )
    )SQL",
              {blob(device)});
    db_->exec("UPDATE lim_auth_session SET revoked = 1 WHERE device = $1", {blob(device)});
    return {};
}

Result<void> SqlStore::revoke_device(Id device) {
    return transact(TransactionMode::Write, [&] { return revoke_device_access(device, {}); });
}

Result<StoredAccount> SqlStore::insert_account(Id id, std::string_view username,
                                               std::string_view display_name,
                                               std::string_view password_hash, Sequence now) {
    auto inserted = db_->query(R"SQL(
        INSERT INTO lim_account(id, username, display_name, password_hash, created_at)
        VALUES ($1, $2, $3, NULLIF($4, ''), $5) ON CONFLICT DO NOTHING RETURNING id
    )SQL",
                               {blob(id), username, display_name, password_hash, now});
    if (!inserted->next()) {
        return fail(Error::UsernameTaken);
    }
    return StoredAccount{id, std::string(username), std::string(display_name),
                         std::string(password_hash)};
}

Result<StoredAccount> SqlStore::create_account(Id id, std::string_view username,
                                               std::string_view display_name,
                                               std::string_view password_hash) {
    return transact(TransactionMode::Write,
                    [&] { return insert_account(id, username, display_name, password_hash, 0); });
}

Result<AuthContext> SqlStore::register_account_with_login(
    Id account, std::string_view username, std::string_view display_name,
    std::string_view password_hash, Id login, Id device, std::string_view device_name,
    Id credential, SecretDigest access_digest, SecretDigest refresh_digest, Sequence now,
    Sequence access_expires, Sequence refresh_expires, std::string_view email) {
    return transact(TransactionMode::Write, [&]() -> Result<AuthContext> {
        if (const auto inserted =
                insert_account(account, username, display_name, password_hash, now);
            !inserted) {
            return std::unexpected(inserted.error());
        }
        if (!email.empty()) {
            if (auto added = replace_login_email(account, email); !added) {
                return std::unexpected(added.error());
            }
        }
        return insert_login(login, account, device, device_name, credential, access_digest,
                            refresh_digest, now, access_expires, refresh_expires);
    });
}

Result<StoredAccount> SqlStore::account_by_username(std::string_view username) {
    return transact(TransactionMode::Read, [&]() -> Result<StoredAccount> {
        const auto email = username.contains('@') ? normalized_email(username) : std::nullopt;
        const auto identifier = email ? std::string_view(*email) : username;
        auto rows = db_->query(R"SQL(
            SELECT id, username, display_name, password_hash FROM lim_account
            WHERE (username = $1 OR id = (SELECT account FROM lim_login_email WHERE email = $1))
              AND password_hash IS NOT NULL
        )SQL",
                               {identifier});
        if (!rows->next()) {
            return fail(Error::Unauthenticated);
        }
        return StoredAccount{decode_id(rows->bytes(0)), text(*rows, 1), text(*rows, 2),
                             text(*rows, 3)};
    });
}

Result<AuthContext> SqlStore::create_login(Id login, Id account, Id device,
                                           std::string_view device_name, Id credential,
                                           SecretDigest access_digest, SecretDigest refresh_digest,
                                           Sequence now, Sequence access_expires,
                                           Sequence refresh_expires) {
    return transact(TransactionMode::Write, [&] {
        return insert_login(login, account, device, device_name, credential, access_digest,
                            refresh_digest, now, access_expires, refresh_expires);
    });
}

Result<AuthContext> SqlStore::insert_login(Id login, Id account, Id device,
                                           std::string_view device_name, Id credential,
                                           SecretDigest access_digest, SecretDigest refresh_digest,
                                           Sequence now, Sequence access_expires,
                                           Sequence refresh_expires) {
    auto profile = db_->query(R"SQL(
        SELECT username, display_name, g.generation FROM lim_account a
        LEFT JOIN lim_metadata g ON g.singleton = 1 WHERE a.id = $1
    )SQL",
                              {blob(account)});
    if (!profile->next() || profile->text(0).empty()) {
        return fail(Error::Unauthenticated);
    }
    const auto username = text(*profile, 0);
    const auto display_name = text(*profile, 1);
    const auto generation = decode_id(profile->bytes(2));
    profile.reset();
    db_->exec(R"SQL(
        INSERT INTO lim_device(id, account, credential, name, created_at, last_seen)
        VALUES ($1, $2, $3, $4, $5, $5) ON CONFLICT DO NOTHING
    )SQL",
              {blob(device), blob(account), blob(credential), device_name, now});
    auto device_row = db_->query(R"SQL(
        SELECT account, credential, revoked FROM lim_device WHERE id = $1
    )SQL",
                                 {blob(device)});
    if (!device_row->next() || decode_id(device_row->bytes(0)) != account) {
        return fail(Error::Unauthenticated);
    }
    if (device_row->integer(2) != 0) {
        return fail(Error::DeviceRevoked);
    }
    const auto stored_credential = decode_id(device_row->bytes(1));
    device_row.reset();
    db_->exec("UPDATE lim_device SET last_seen = $2 WHERE id = $1", {blob(device), now});
    db_->exec(R"SQL(
        INSERT INTO lim_auth_session(id, account, device, access_digest, refresh_digest,
                                     access_expires, refresh_expires, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    )SQL",
              {blob(login), blob(account), blob(device), blob(access_digest), blob(refresh_digest),
               access_expires, refresh_expires, now});
    return AuthContext{Session{account, device, generation, stored_credential},
                       login,
                       username,
                       display_name,
                       access_expires,
                       refresh_expires};
}

Result<AuthContext> SqlStore::rotate_login(SecretDigest old_refresh, SecretDigest access_digest,
                                           SecretDigest refresh_digest, Sequence now,
                                           Sequence access_expires, Sequence refresh_expires) {
    return transact(TransactionMode::Write, [&]() -> Result<AuthContext> {
        auto rows = db_->query(R"SQL(
            UPDATE lim_auth_session SET access_digest = $2, refresh_digest = $3,
                access_expires = $4, refresh_expires = $5
            WHERE refresh_digest = $1 AND revoked = 0 AND refresh_expires > $6
            RETURNING id, account, device
        )SQL",
                               {blob(old_refresh), blob(access_digest), blob(refresh_digest),
                                access_expires, refresh_expires, now});
        if (!rows->next()) {
            return fail(Error::Unauthenticated);
        }
        const auto login = decode_id(rows->bytes(0));
        const auto account = decode_id(rows->bytes(1));
        const auto device = decode_id(rows->bytes(2));
        rows.reset();
        auto context = db_->query(R"SQL(
            SELECT a.username, a.display_name, d.credential, d.revoked, g.generation
            FROM lim_account a JOIN lim_device d ON d.account = a.id
            LEFT JOIN lim_metadata g ON g.singleton = 1
            WHERE a.id = $1 AND d.id = $2
        )SQL",
                                  {blob(account), blob(device)});
        if (!context->next() || context->integer(3) != 0) {
            return fail(Error::DeviceRevoked);
        }
        return AuthContext{
            Session{account, device, decode_id(context->bytes(4)), decode_id(context->bytes(2))},
            login,
            text(*context, 0),
            text(*context, 1),
            access_expires,
            refresh_expires};
    });
}

Result<AuthContext> SqlStore::access_session(SecretDigest access_digest, Sequence now) {
    return transact(TransactionMode::Read, [&]() -> Result<AuthContext> {
        auto rows = db_->query(R"SQL(
            SELECT s.id, d.account, d.id, d.credential, a.username, a.display_name,
                   s.access_expires, s.refresh_expires, d.revoked, s.revoked, g.generation
            FROM lim_auth_session s JOIN lim_device d ON d.id = s.device
            JOIN lim_account a ON a.id = d.account
            LEFT JOIN lim_metadata g ON g.singleton = 1
            WHERE s.access_digest = $1 AND s.access_expires > $2
        )SQL",
                               {blob(access_digest), now});
        if (!rows->next() || rows->integer(9) != 0) {
            return fail(Error::Unauthenticated);
        }
        if (rows->integer(8) != 0) {
            return fail(Error::DeviceRevoked);
        }
        return AuthContext{Session{decode_id(rows->bytes(1)), decode_id(rows->bytes(2)),
                                   decode_id(rows->bytes(10)), decode_id(rows->bytes(3))},
                           decode_id(rows->bytes(0)),
                           text(*rows, 4),
                           text(*rows, 5),
                           rows->integer(6),
                           rows->integer(7)};
    });
}

Result<void> SqlStore::logout(Id login, Id account) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        auto rows = db_->query(R"SQL(
            UPDATE lim_auth_session SET revoked = 1
            WHERE id = $1 AND account = $2 RETURNING id
        )SQL",
                               {blob(login), blob(account)});
        if (!rows->next()) {
            return fail(Error::Unauthenticated);
        }
        return {};
    });
}

Result<std::vector<AccountProfile>>
SqlStore::search_accounts(const Session& session, std::string_view prefix, Sequence limit) {
    return transact(TransactionMode::Read, [&]() -> Result<std::vector<AccountProfile>> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if (limit < 0 || prefix.find('\0') != prefix.npos) {
            return fail(Error::InvalidArgument);
        }
        std::string escaped;
        for (const auto character : prefix) {
            if (character == '\\' || character == '%' || character == '_') {
                escaped.push_back('\\');
            }
            escaped.push_back(character);
        }
        const auto user_pattern = escaped + "%";
        const auto name_pattern = "%" + escaped + "%";
        auto rows = db_->query(R"SQL(
            SELECT id, username, display_name FROM lim_account
            WHERE username IS NOT NULL
              AND (username LIKE $1 ESCAPE '\' OR LOWER(display_name) LIKE $2 ESCAPE '\')
            ORDER BY CASE WHEN username = $4 THEN 0
                          WHEN username LIKE $1 ESCAPE '\' THEN 1 ELSE 2 END,
                     username LIMIT $3
        )SQL",
                               {view(user_pattern), view(name_pattern), limit, prefix});
        std::vector<AccountProfile> accounts;
        while (rows->next()) {
            accounts.push_back({decode_id(rows->bytes(0)), text(*rows, 1), text(*rows, 2)});
        }
        return accounts;
    });
}

Result<std::vector<DeviceSummary>> SqlStore::list_devices(const Session& session) {
    return transact(TransactionMode::Read, [&]() -> Result<std::vector<DeviceSummary>> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        auto rows = db_->query(R"SQL(
            SELECT id, name, created_at, last_seen, revoked FROM lim_device
            WHERE account = $1 ORDER BY created_at, id
        )SQL",
                               {blob(session.account)});
        std::vector<DeviceSummary> devices;
        while (rows->next()) {
            devices.push_back({decode_id(rows->bytes(0)), text(*rows, 1), rows->integer(2),
                               rows->integer(3), rows->integer(4) != 0});
        }
        return devices;
    });
}

Result<void> SqlStore::remove_device(const Session& session, Id device) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (const auto auth = authenticate(session); !auth) {
            return auth;
        }
        return revoke_device_access(device, session.account);
    });
}

} // namespace lim::storage_detail
