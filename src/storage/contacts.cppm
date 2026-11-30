module;
#include <cstddef>
#include <expected>
#include <initializer_list>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

module lim.storage;
import :database;
import :store_internal;

namespace lim::storage_detail {
namespace {

constexpr std::string_view kContactSelect = R"SQL(
    SELECT a.id, a.username, a.display_name, c.remark, c.group_tag, c.starred, c.updated_at
    FROM lim_contact c JOIN lim_account a ON a.id = c.contact
)SQL";

constexpr std::string_view kRequestSelect = R"SQL(
    SELECT r.id, f.id, f.username, f.display_name, t.id, t.username, t.display_name,
           r.note, r.status, r.created_at, r.updated_at
    FROM lim_contact_request r
    JOIN lim_account f ON f.id = r.from_account
    JOIN lim_account t ON t.id = r.to_account
)SQL";

ContactEntry read_contact(Rows& rows) {
    return {decode_id(rows.bytes(0)), text(rows, 1),  text(rows, 2), text(rows, 3), text(rows, 4),
            rows.integer(5) != 0,     rows.integer(6)};
}

ContactRequest read_request(Rows& rows) {
    return {decode_id(rows.bytes(0)),
            decode_id(rows.bytes(1)),
            text(rows, 2),
            text(rows, 3),
            decode_id(rows.bytes(4)),
            text(rows, 5),
            text(rows, 6),
            text(rows, 7),
            text(rows, 8),
            rows.integer(9),
            rows.integer(10)};
}

bool account_exists(Database& db, Id account) {
    return account != kSystemAccount &&
           db.query("SELECT 1 FROM lim_account WHERE id = $1", {blob(account)})->next();
}

bool valid_text(std::string_view value, std::size_t limit) {
    if (value.size() > limit) {
        return false;
    }
    while (!value.empty()) {
        const auto first = static_cast<unsigned char>(value.front());
        value.remove_prefix(1);
        if (first > 0 && first <= 0x7f) {
            continue;
        }
        if (first < 0xc2 || first > 0xf4) {
            return false;
        }
        const std::size_t tail = first <= 0xdf ? 1 : first <= 0xef ? 2 : 3;
        if (value.size() < tail) {
            return false;
        }
        for (std::size_t index = 0; index < tail; ++index) {
            const auto byte = static_cast<unsigned char>(value[index]);
            if (byte < 0x80 || byte > 0xbf) {
                return false;
            }
        }
        const auto second = static_cast<unsigned char>(value.front());
        // Exclude overlong encodings, UTF-16 surrogates and values above U+10FFFF.
        if ((first == 0xe0 && second < 0xa0) || (first == 0xed && second > 0x9f) ||
            (first == 0xf0 && second < 0x90) || (first == 0xf4 && second > 0x8f)) {
            return false;
        }
        value.remove_prefix(tail);
    }
    return true;
}

} // namespace

bool SqlStore::has_contact(Id owner, Id target) {
    return db_
        ->query("SELECT 1 FROM lim_contact WHERE owner = $1 AND contact = $2",
                {blob(owner), blob(target)})
        ->next();
}

bool SqlStore::has_block(Id first, Id second) {
    return db_
        ->query(R"SQL(
        SELECT 1 FROM lim_block
        WHERE (owner = $1 AND blocked = $2) OR (owner = $2 AND blocked = $1)
    )SQL",
                {blob(first), blob(second)})
        ->next();
}

AccountPrefs SqlStore::account_prefs(Id account) {
    auto rows =
        db_->query("SELECT direct_policy, call_policy FROM lim_account_prefs WHERE account = $1",
                   {blob(account)});
    if (rows->next()) {
        return {text(*rows, 0), text(*rows, 1)};
    }
    return {};
}

bool SqlStore::allows_direct(Id initiator, Id target) {
    return !has_block(initiator, target) &&
           (account_prefs(target).direct_policy == "everyone" || has_contact(target, initiator));
}

Result<Id> SqlStore::direct_peer(Id conversation, Id account) {
    auto rows = db_->query(R"SQL(
        SELECT peer.account FROM lim_account_member peer
        JOIN lim_account_member self ON self.conversation = peer.conversation AND self.account = $2
        WHERE peer.conversation = $1 AND peer.account <> $2 LIMIT 2
    )SQL",
                           {blob(conversation), blob(account)});
    if (!rows->next()) {
        return fail(Error::NotFoundOrForbidden);
    }
    const auto peer = decode_id(rows->bytes(0));
    if (rows->next()) {
        return fail(Error::NotFoundOrForbidden);
    }
    return peer;
}

Result<ConversationSummary> SqlStore::summary_for_start(const Session& session, Id conversation) {
    auto summary = summary_for(session, conversation);
    if (summary && summary->kind == "direct") {
        const auto peer = direct_peer(conversation, session.account);
        if (!peer || !allows_direct(session.account, *peer)) {
            return fail(Error::NotFoundOrForbidden);
        }
    }
    return summary;
}

Result<ContactEntry> SqlStore::contact_entry(Id owner, Id target) {
    const auto sql = std::string(kContactSelect) + " WHERE c.owner = $1 AND c.contact = $2";
    auto rows = db_->query(sql.c_str(), {blob(owner), blob(target)});
    if (!rows->next()) {
        return fail(Error::NotFoundOrForbidden);
    }
    return read_contact(*rows);
}

Result<std::vector<ContactEntry>> SqlStore::list_contact_entries(const Session& session) {
    return transact(TransactionMode::Read, [&]() -> Result<std::vector<ContactEntry>> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        const auto sql = std::string(kContactSelect) +
                         " WHERE c.owner = $1 ORDER BY c.starred DESC, a.display_name, a.id";
        auto rows = db_->query(sql.c_str(), {blob(session.account)});
        std::vector<ContactEntry> entries;
        while (rows->next()) {
            entries.push_back(read_contact(*rows));
        }
        return entries;
    });
}

Result<ContactEntry> SqlStore::update_contact(const Session& session, Id target,
                                              std::optional<std::string_view> remark,
                                              std::optional<std::string_view> group_tag,
                                              std::optional<bool> starred, Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<ContactEntry> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if ((remark && !valid_text(*remark, 48)) || (group_tag && !valid_text(*group_tag, 32)) ||
            now < 0) {
            return fail(Error::InvalidArgument);
        }
        auto entry = contact_entry(session.account, target);
        if (!entry || (!remark && !group_tag && !starred)) {
            return entry;
        }
        if (remark) {
            entry->remark = *remark;
        }
        if (group_tag) {
            entry->group_tag = *group_tag;
        }
        if (starred) {
            entry->starred = *starred;
        }
        entry->updated_at = now;
        db_->exec(R"SQL(
            UPDATE lim_contact SET remark = $3, group_tag = $4, starred = $5, updated_at = $6
            WHERE owner = $1 AND contact = $2
        )SQL",
                  {blob(session.account), blob(target), view(entry->remark), view(entry->group_tag),
                   static_cast<Sequence>(entry->starred), now});
        return entry;
    });
}

Result<ContactRequest> SqlStore::contact_request(Id request_id, Id actor) {
    const auto sql = std::string(kRequestSelect) +
                     " WHERE r.id = $1 AND (r.from_account = $2 OR r.to_account = $2)";
    auto rows = db_->query(sql.c_str(), {blob(request_id), blob(actor)});
    if (!rows->next()) {
        return fail(Error::NotFoundOrForbidden);
    }
    return read_request(*rows);
}

Result<ContactRequestOutcome> SqlStore::resolve_contact_request(ContactRequest request, Id actor,
                                                                bool accept, bool automatic,
                                                                Sequence now) {
    request.status = accept ? "accepted" : "rejected";
    request.updated_at = now;
    db_->exec("UPDATE lim_contact_request SET status = $2, updated_at = $3 WHERE id = $1",
              {blob(request.id), view(request.status), now});
    std::optional<ContactEntry> contact;
    if (accept) {
        db_->exec(R"SQL(
            INSERT INTO lim_contact(owner, contact, created_at, updated_at)
            VALUES ($1, $2, $3, $3), ($2, $1, $3, $3) ON CONFLICT DO NOTHING
        )SQL",
                  {blob(request.from_account), blob(request.to_account), now});
        auto entry = contact_entry(actor, request.from_account);
        if (!entry) {
            return std::unexpected(entry.error());
        }
        contact = std::move(*entry);
    }
    return ContactRequestOutcome{std::move(request), automatic, std::move(contact)};
}

Result<ContactRequestOutcome> SqlStore::send_contact_request(const Session& session, Id request_id,
                                                             Id target, std::string_view note,
                                                             Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<ContactRequestOutcome> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if (target == session.account || request_id == Id{} || !valid_text(note, 160) || now < 0) {
            return fail(Error::InvalidArgument);
        }
        if (!account_exists(*db_, target) || has_block(session.account, target)) {
            return fail(Error::NotFoundOrForbidden);
        }
        // The write transaction serializes contact mutations and opposing requests.
        const auto sql = std::string(kRequestSelect) + R"SQL(
            WHERE r.status = 'pending' AND (
                (r.from_account = $1 AND r.to_account = $2) OR
                (r.from_account = $2 AND r.to_account = $1))
            ORDER BY CASE WHEN r.to_account = $1 THEN 0 ELSE 1 END LIMIT 1
        )SQL";
        auto rows = db_->query(sql.c_str(), {blob(session.account), blob(target)});
        if (rows->next()) {
            auto request = read_request(*rows);
            rows.reset();
            if (request.to_account == session.account) {
                return resolve_contact_request(std::move(request), session.account, true, true,
                                               now);
            }
            db_->exec("UPDATE lim_contact_request SET note = $2, updated_at = $3 WHERE id = $1",
                      {blob(request.id), note, now});
            request.note = note;
            request.updated_at = now;
            return ContactRequestOutcome{std::move(request), false, std::nullopt};
        }
        rows.reset();
        if (has_contact(session.account, target) && has_contact(target, session.account)) {
            return fail(Error::InvalidArgument);
        }
        if (!db_->query(R"SQL(
            INSERT INTO lim_contact_request(id, from_account, to_account, note, status,
                                            created_at, updated_at)
            VALUES ($1, $2, $3, $4, 'pending', $5, $5)
            ON CONFLICT DO NOTHING RETURNING id
        )SQL",
                        {blob(request_id), blob(session.account), blob(target), note, now})
                 ->next()) {
            return fail(Error::IdempotencyConflict);
        }
        auto request = contact_request(request_id, session.account);
        if (!request) {
            return std::unexpected(request.error());
        }
        return ContactRequestOutcome{std::move(*request), false, std::nullopt};
    });
}

Result<ContactRequestList> SqlStore::list_contact_requests(const Session& session) {
    return transact(TransactionMode::Read, [&]() -> Result<ContactRequestList> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        const auto sql = std::string(kRequestSelect) + R"SQL(
            WHERE r.from_account = $1 OR r.to_account = $1 ORDER BY r.updated_at DESC, r.id
        )SQL";
        auto rows = db_->query(sql.c_str(), {blob(session.account)});
        ContactRequestList list;
        while (rows->next()) {
            auto request = read_request(*rows);
            auto& entries = request.to_account == session.account ? list.incoming : list.outgoing;
            entries.push_back(std::move(request));
        }
        return list;
    });
}

Result<ContactRequestOutcome> SqlStore::respond_contact_request(const Session& session,
                                                                Id request_id, bool accept,
                                                                Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<ContactRequestOutcome> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if (now < 0) {
            return fail(Error::InvalidArgument);
        }
        auto request = contact_request(request_id, session.account);
        if (!request || request->to_account != session.account || request->status != "pending" ||
            has_block(request->from_account, request->to_account)) {
            return fail(Error::NotFoundOrForbidden);
        }
        return resolve_contact_request(std::move(*request), session.account, accept, false, now);
    });
}

Result<void> SqlStore::block_account(const Session& session, Id target, Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (const auto auth = authenticate(session); !auth) {
            return auth;
        }
        if (target == session.account || now < 0) {
            return fail(Error::InvalidArgument);
        }
        if (!account_exists(*db_, target)) {
            return fail(Error::NotFoundOrForbidden);
        }
        db_->exec(R"SQL(
            INSERT INTO lim_block(owner, blocked, created_at) VALUES ($1, $2, $3)
            ON CONFLICT DO NOTHING
        )SQL",
                  {blob(session.account), blob(target), now});
        db_->exec(R"SQL(
            UPDATE lim_contact_request SET status = 'canceled', updated_at = $3
            WHERE status = 'pending' AND (
                (from_account = $1 AND to_account = $2) OR
                (from_account = $2 AND to_account = $1))
        )SQL",
                  {blob(session.account), blob(target), now});
        return {};
    });
}

Result<void> SqlStore::unblock_account(const Session& session, Id target) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (const auto auth = authenticate(session); !auth) {
            return auth;
        }
        db_->exec("DELETE FROM lim_block WHERE owner = $1 AND blocked = $2",
                  {blob(session.account), blob(target)});
        return {};
    });
}

Result<std::vector<AccountProfile>> SqlStore::list_blocks(const Session& session) {
    return transact(TransactionMode::Read, [&]() -> Result<std::vector<AccountProfile>> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        auto rows = db_->query(R"SQL(
            SELECT a.id, a.username, a.display_name FROM lim_block b
            JOIN lim_account a ON a.id = b.blocked WHERE b.owner = $1 ORDER BY a.display_name, a.id
        )SQL",
                               {blob(session.account)});
        std::vector<AccountProfile> blocks;
        while (rows->next()) {
            blocks.push_back({decode_id(rows->bytes(0)), text(*rows, 1), text(*rows, 2)});
        }
        return blocks;
    });
}

Result<AccountPrefs> SqlStore::get_account_prefs(const Session& session) {
    return transact(TransactionMode::Read, [&]() -> Result<AccountPrefs> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        return account_prefs(session.account);
    });
}

Result<AccountPrefs> SqlStore::set_account_prefs(const Session& session,
                                                 std::optional<std::string_view> direct_policy,
                                                 std::optional<std::string_view> call_policy,
                                                 Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<AccountPrefs> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if ((direct_policy && *direct_policy != "everyone" && *direct_policy != "contacts_only") ||
            (call_policy && *call_policy != "everyone" && *call_policy != "contacts_only" &&
             *call_policy != "nobody") ||
            now < 0) {
            return fail(Error::InvalidArgument);
        }
        auto prefs = account_prefs(session.account);
        if (!direct_policy && !call_policy) {
            return prefs;
        }
        if (direct_policy) {
            prefs.direct_policy = *direct_policy;
        }
        if (call_policy) {
            prefs.call_policy = *call_policy;
        }
        db_->exec(R"SQL(
            INSERT INTO lim_account_prefs(account, direct_policy, call_policy, updated_at)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT(account) DO UPDATE SET direct_policy = excluded.direct_policy,
                call_policy = excluded.call_policy, updated_at = excluded.updated_at
        )SQL",
                  {blob(session.account), view(prefs.direct_policy), view(prefs.call_policy), now});
        return prefs;
    });
}

} // namespace lim::storage_detail
