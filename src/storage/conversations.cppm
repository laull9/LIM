module;
#include <algorithm>
#include <cstddef>
#include <expected>
#include <initializer_list>
#include <limits>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

module lim.storage;
import :store_internal;
import :database;

namespace lim::storage_detail {

std::string hex_id(const Id& id) {
    constexpr std::string_view kHex = "0123456789abcdef";
    std::string out;
    out.reserve(32);
    for (const auto byte : id.bytes) {
        const auto value = std::to_integer<unsigned int>(byte);
        out.push_back(kHex[value >> 4]);
        out.push_back(kHex[value & 0xf]);
    }
    return out;
}

Result<Room> SqlStore::authorized_room(const Session& session, Id conversation) {
    if (const auto auth = authenticate(session); !auth) {
        return std::unexpected(auth.error());
    }
    auto rows = db_->query(R"SQL(
        SELECT c.last_seq, c.retained_after,
               CASE WHEN COALESCE(m.joined_after, 0) > COALESCE(a.joined_after, 0)
                    THEN m.joined_after ELSE COALESCE(a.joined_after, 0) END,
               c.kind, c.group_instance_id, c.epoch, c.rekey_required, c.created_by
        FROM lim_conversation c
        LEFT JOIN lim_account_member a ON a.conversation = c.id AND a.account = $2
        LEFT JOIN lim_member m ON m.conversation = c.id AND m.device = $3
        WHERE c.id = $1 AND (
            (c.profile = 'host' AND (a.account IS NOT NULL OR m.device IS NOT NULL)) OR
            (c.profile = 'mls' AND a.account IS NOT NULL AND m.device IS NOT NULL)
        )
    )SQL",
                           {blob(conversation), blob(session.account), blob(session.device)});
    if (!rows->next()) {
        return fail(Error::NotFoundOrForbidden);
    }
    return Room{rows->integer(0),
                rows->integer(1),
                rows->integer(2),
                text(*rows, 3),
                optional_id(rows->bytes(4)),
                rows->integer(5),
                rows->integer(6) != 0,
                optional_id(rows->bytes(7))};
}

Result<std::vector<Id>> SqlStore::authorized_conversations(const Session& session,
                                                           std::span<const Id> conversations) {
    if (conversations.size() > kMaxConversationSubscriptions) {
        return fail(Error::InvalidArgument);
    }
    return transact(TransactionMode::Read, [&]() -> Result<std::vector<Id>> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if (conversations.empty()) {
            return std::vector<Id>{};
        }
        std::string sql = R"SQL(
            SELECT c.id FROM lim_conversation c
            LEFT JOIN lim_account_member a ON a.conversation = c.id AND a.account = $1
            LEFT JOIN lim_member m ON m.conversation = c.id AND m.device = $2
            WHERE (
                (c.profile = 'host' AND (a.account IS NOT NULL OR m.device IS NOT NULL)) OR
                (c.profile = 'mls' AND a.account IS NOT NULL AND m.device IS NOT NULL)
            ) AND c.id IN (
        )SQL";
        std::vector<Parameter> parameters{blob(session.account), blob(session.device)};
        parameters.reserve(conversations.size() + parameters.size());
        for (const auto& conversation : conversations) {
            if (parameters.size() > 2) {
                sql += ", ";
            }
            parameters.emplace_back(blob(conversation));
            sql += '$';
            sql += std::to_string(parameters.size());
        }
        sql += ')';
        auto rows = db_->query(sql.c_str(), parameters);
        std::vector<Id> allowed;
        while (rows->next()) {
            allowed.push_back(decode_id(rows->bytes(0)));
        }
        // Preserve the request order while returning each authorized room only once.
        std::vector<Id> result;
        for (const auto conversation : conversations) {
            if (auto match = std::ranges::find(allowed, conversation); match != allowed.end()) {
                result.push_back(conversation);
                allowed.erase(match);
            }
        }
        return result;
    });
}

Result<CallPeer> SqlStore::can_call_conversation(const Session& session, Id conversation) {
    return transact(TransactionMode::Read, [&]() -> Result<CallPeer> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (room->kind != "direct") {
            return fail(Error::NotFoundOrForbidden);
        }
        const auto peer = direct_peer(conversation, session.account);
        if (!peer || has_block(session.account, *peer)) {
            return fail(Error::NotFoundOrForbidden);
        }
        const auto policy = account_prefs(*peer).call_policy;
        if (policy == "nobody" ||
            (policy == "contacts_only" && !has_contact(*peer, session.account))) {
            return fail(Error::NotFoundOrForbidden);
        }
        auto rows = db_->query(R"SQL(
            SELECT d.id FROM lim_device d
            LEFT JOIN lim_member m ON m.device = d.id AND m.conversation = $2
            WHERE d.account = $1 AND d.revoked = 0 AND ($3 = 0 OR m.device IS NOT NULL)
            ORDER BY d.id
        )SQL",
                               {blob(*peer), blob(conversation),
                                static_cast<Sequence>(room->group_instance_id.has_value())});
        CallPeer result{*peer, {}};
        while (rows->next()) {
            result.allowed_devices.push_back(decode_id(rows->bytes(0)));
        }
        return result;
    });
}

namespace {

constexpr DefaultRoomNames kLegacyRoomNames{"与自己对话", "系统消息", "LIM 系统通知", "LIM System"};

} // namespace

void SqlStore::ensure_system_actor(const DefaultRoomNames& names) {
    db_->exec(R"SQL(
        INSERT INTO lim_account(id, display_name) VALUES ($1, $2)
        ON CONFLICT DO NOTHING
    )SQL",
              {blob(kSystemAccount), names.system_account_name});
    db_->exec(R"SQL(
        INSERT INTO lim_device(id, account, credential, name) VALUES ($1, $2, $3, $4)
        ON CONFLICT DO NOTHING
    )SQL",
              {blob(kSystemDevice), blob(kSystemAccount), blob(kSystemCredential),
               names.system_device_name});
}

std::vector<AccountProfile> SqlStore::conversation_members(Id conversation) {
    auto rows = db_->query(R"SQL(
        SELECT a.id, a.username, a.display_name
        FROM lim_account_member m JOIN lim_account a ON a.id = m.account
        WHERE m.conversation = $1 AND a.username IS NOT NULL ORDER BY a.username
    )SQL",
                           {blob(conversation)});
    std::vector<AccountProfile> members;
    while (rows->next()) {
        members.push_back({decode_id(rows->bytes(0)), text(*rows, 1), text(*rows, 2)});
    }
    return members;
}

Result<ConversationSummary> SqlStore::summary_for(const Session& session, Id conversation) {
    const auto room = authorized_room(session, conversation);
    if (!room) {
        return std::unexpected(room.error());
    }
    auto rows = db_->query(R"SQL(
        SELECT c.title, c.profile, CAST(COUNT(a.account) AS BIGINT)
        FROM lim_conversation c LEFT JOIN lim_account_member a
          ON c.id = a.conversation AND a.account = $2
        WHERE c.id = $1 GROUP BY c.title, c.profile
    )SQL",
                           {blob(conversation), blob(session.account)});
    if (!rows->next()) {
        return fail(Error::NotFoundOrForbidden);
    }
    ConversationSummary summary{};
    summary.id = conversation;
    summary.after = std::max(room->retained_after, room->joined_after);
    summary.last_seq = room->last_seq;
    auto read = db_->query("SELECT seq FROM lim_read_position WHERE account = $1 AND conversation = $2",
                           {blob(session.account), blob(conversation)});
    summary.read_seq = read->next() ? std::max(summary.after, read->integer(0)) : summary.after;
    summary.kind = room->kind;
    summary.title = text(*rows, 0);
    summary.profile = text(*rows, 1);
    summary.account_scoped = rows->integer(2) != 0;
    summary.group_instance_id = room->group_instance_id;
    summary.epoch = room->epoch;
    summary.rekey_required = room->rekey_required;
    if (summary.account_scoped) {
        summary.members = conversation_members(conversation);
    }
    return summary;
}

Result<ConversationSummary> SqlStore::conversation_summary(const Session& session,
                                                           Id conversation) {
    return transact(TransactionMode::Read, [&] { return summary_for(session, conversation); });
}

Result<ConversationPage> SqlStore::list_conversations(const Session& session,
                                                      std::optional<Id> after) {
    return transact(TransactionMode::Read, [&]() -> Result<ConversationPage> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        const auto cursor = after.value_or(Id{});
        auto rows = db_->query(R"SQL(
            WITH scoped AS (
                SELECT conversation, joined_after, CAST(1 AS BIGINT) AS account_scoped,
                       CAST(0 AS BIGINT) AS device_scoped
                FROM lim_account_member WHERE account = $1
                UNION ALL
                SELECT conversation, joined_after, CAST(0 AS BIGINT), CAST(1 AS BIGINT)
                FROM lim_member WHERE device = $2
            ), room_page AS (
                SELECT c.id, c.retained_after, MAX(scoped.joined_after) AS joined_after, c.last_seq,
                       MAX(scoped.account_scoped) AS account_scoped, c.kind, c.title,
                       c.profile, c.group_instance_id, c.epoch, c.rekey_required
                FROM scoped JOIN lim_conversation c ON c.id = scoped.conversation
                WHERE ($3 = 0 OR c.id > $4)
                GROUP BY c.id, c.retained_after, c.last_seq, c.kind, c.title,
                         c.profile, c.group_instance_id, c.epoch, c.rekey_required
                HAVING c.profile = 'host' OR
                       (MAX(scoped.account_scoped) = 1 AND MAX(scoped.device_scoped) = 1)
                ORDER BY c.id LIMIT $5
            )
            SELECT p.*, a.id, a.username, a.display_name, COALESCE(r.seq, 0)
            FROM room_page p LEFT JOIN lim_read_position r ON r.account = $1 AND r.conversation = p.id
            LEFT JOIN lim_account_member m ON m.conversation = p.id AND p.account_scoped = 1
            LEFT JOIN lim_account a ON a.id = m.account AND a.username IS NOT NULL
            ORDER BY p.id, a.username
        )SQL",
                               {blob(session.account), blob(session.device),
                                static_cast<Sequence>(after.has_value()), blob(cursor),
                                static_cast<Sequence>(kPageEvents + 1)});
        ConversationPage page;
        while (rows->next()) {
            const auto id = decode_id(rows->bytes(0));
            if (page.conversations.empty() || page.conversations.back().id != id) {
                if (page.conversations.size() == kPageEvents) {
                    page.next_after = page.conversations.back().id;
                    break;
                }
                page.conversations.push_back(
                    ConversationSummary{id,
                                        std::max(rows->integer(1), rows->integer(2)),
                                        rows->integer(3),
                                        text(*rows, 5),
                                        text(*rows, 6),
                                        {},
                                        rows->integer(4) != 0,
                                        text(*rows, 7),
                                        optional_id(rows->bytes(8)),
                                        rows->integer(9),
                                        rows->integer(10) != 0,
                                        std::max({rows->integer(1), rows->integer(2), rows->integer(14)})});
            }
            if (const auto account = optional_id(rows->bytes(11))) {
                page.conversations.back().members.push_back(
                    {*account, text(*rows, 12), text(*rows, 13)});
            }
        }
        return page;
    });
}

Result<ReadReceipt> SqlStore::mark_read(const Session& session, Id conversation, Sequence through) {
    return transact(TransactionMode::Write, [&]() -> Result<ReadReceipt> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (through < 0 || through > room->last_seq) {
            return fail(Error::InvalidArgument);
        }
        const auto floor = std::max(room->retained_after, room->joined_after);
        if (through > floor) {
            auto changed = db_->query(R"SQL(
                INSERT INTO lim_read_position(account, conversation, seq) VALUES ($1, $2, $3)
                ON CONFLICT (account, conversation) DO UPDATE SET seq = excluded.seq
                WHERE lim_read_position.seq < excluded.seq RETURNING seq
            )SQL",
                                      {blob(session.account), blob(conversation), through});
            if (changed->next()) {
                return ReadReceipt{through, true};
            }
        }
        auto current =
            db_->query("SELECT seq FROM lim_read_position WHERE account = $1 AND conversation = $2",
                       {blob(session.account), blob(conversation)});
        return ReadReceipt{current->next() ? std::max(floor, current->integer(0)) : floor, false};
    });
}

Result<void> SqlStore::create_host_conversation(Id conversation) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        db_->exec("INSERT INTO lim_conversation(id) VALUES ($1) ON CONFLICT DO NOTHING",
                  {blob(conversation)});
        return {};
    });
}

Result<void> SqlStore::set_member(Id conversation, Id device, bool active) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        auto rows = db_->query(R"SQL(
            SELECT c.last_seq, d.revoked FROM lim_conversation c CROSS JOIN lim_device d
            WHERE c.id = $1 AND d.id = $2 AND c.profile = 'host'
        )SQL",
                               {blob(conversation), blob(device)});
        if (!rows->next()) {
            return fail(Error::NotFoundOrForbidden);
        }
        if (active && rows->integer(1) != 0) {
            return fail(Error::DeviceRevoked);
        }
        const auto floor = rows->integer(0);
        rows.reset();
        if (active) {
            db_->exec(R"SQL(
                INSERT INTO lim_member(conversation, device, joined_after) VALUES ($1, $2, $3)
                ON CONFLICT DO NOTHING
            )SQL",
                      {blob(conversation), blob(device), floor});
        } else {
            db_->exec("DELETE FROM lim_member WHERE conversation = $1 AND device = $2",
                      {blob(conversation), blob(device)});
        }
        return {};
    });
}

Result<void> SqlStore::check_account_capacity(Id account) {
    auto rows =
        db_->query("SELECT COUNT(*) FROM lim_account_member WHERE account = $1", {blob(account)});
    if (!rows->next()) {
        throw DatabaseError{};
    }
    if (rows->integer(0) >= static_cast<Sequence>(kMaxAccountConversations)) {
        return fail(Error::Overloaded);
    }
    return {};
}

Result<void> SqlStore::validate_member_account(Id account) {
    if (!db_->query("SELECT 1 FROM lim_account WHERE id = $1 AND username IS NOT NULL",
                    {blob(account)})
             ->next()) {
        return fail(Error::NotFoundOrForbidden);
    }
    return {};
}

Result<ConversationSummary> SqlStore::start_conversation(const Session& session, Id conversation,
                                                         std::span<const Id> targets,
                                                         std::string_view kind,
                                                         std::string_view title,
                                                         std::string_view direct_key) {
    return transact(TransactionMode::Write, [&]() -> Result<ConversationSummary> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if ((kind != "direct" && kind != "group" && kind != "host") ||
            direct_key.starts_with("system:") || direct_key.starts_with("self:") ||
            targets.size() >= kMaxAccountConversations ||
            (kind == "direct" && (targets.size() != 1 || targets.front() == session.account))) {
            return fail(Error::InvalidArgument);
        }
        if (kind == "direct" && !allows_direct(session.account, targets.front())) {
            return fail(Error::NotFoundOrForbidden);
        }
        if (!direct_key.empty()) {
            auto existing = db_->query(R"SQL(
                SELECT c.id, c.profile, a.account FROM lim_conversation c
                LEFT JOIN lim_account_member a ON a.conversation = c.id AND a.account = $2
                WHERE c.direct_key = $1
            )SQL",
                                       {direct_key, blob(session.account)});
            if (existing->next()) {
                if (existing->bytes(2).empty()) {
                    return fail(Error::NotFoundOrForbidden);
                }
                if (existing->text(1) != "host") {
                    return fail(Error::ProfileMismatch);
                }
                const auto id = decode_id(existing->bytes(0));
                existing.reset();
                return summary_for_start(session, id);
            }
        }
        std::vector<Id> members{session.account};
        for (const auto target : targets) {
            if (std::ranges::find(members, target) != members.end()) {
                continue;
            }
            if (const auto found = validate_member_account(target); !found) {
                return std::unexpected(found.error());
            }
            members.push_back(target);
        }
        for (const auto member : members) {
            if (const auto capacity = check_account_capacity(member); !capacity) {
                return std::unexpected(capacity.error());
            }
        }
        db_->exec(R"SQL(
            INSERT INTO lim_conversation(id, kind, title, direct_key, created_by)
            VALUES ($1, $2, $3, NULLIF($4, ''), $5)
        )SQL",
                  {blob(conversation), kind, title, direct_key, blob(session.account)});
        for (const auto member : members) {
            db_->exec(R"SQL(
                INSERT INTO lim_account_member(conversation, account, joined_after)
                VALUES ($1, $2, 0)
            )SQL",
                      {blob(conversation), blob(member)});
        }
        return summary_for(session, conversation);
    });
}

Result<DefaultRooms> SqlStore::ensure_default_conversations(Id account, Id self_conversation,
                                                            Id system_conversation,
                                                            Id system_event_key, Id self_event_key,
                                                            std::string_view welcome_json,
                                                            std::string_view self_welcome_json) {
    return ensure_default_conversations(account, self_conversation, system_conversation,
                                        system_event_key, self_event_key, welcome_json,
                                        self_welcome_json, kLegacyRoomNames);
}

Result<DefaultRooms> SqlStore::ensure_default_conversations(Id account, Id self_conversation,
                                                            Id system_conversation,
                                                            Id system_event_key, Id self_event_key,
                                                            std::string_view welcome_json,
                                                            std::string_view self_welcome_json,
                                                            const DefaultRoomNames& names) {
    return transact(TransactionMode::Write, [&]() -> Result<DefaultRooms> {
        ensure_system_actor(names);
        const auto account_hex = hex_id(account);
        const auto ensure_room = [&](const std::string& key, Id new_id, std::string_view kind,
                                     std::string_view title, Id initial_key,
                                     std::string_view initial_json) -> Result<ConversationSummary> {
            const std::string kind_owned(kind);
            const std::string title_owned(title);
            auto existing = db_->query(R"SQL(
                SELECT id, last_seq, retained_after, title FROM lim_conversation
                WHERE direct_key = $1 AND created_by = $2 AND profile = 'host' AND kind = $3
            )SQL",
                                       {view(key), blob(account), kind});
            if (existing->next()) {
                const auto id = decode_id(existing->bytes(0));
                const auto last_seq = existing->integer(1);
                const auto floor = existing->integer(2);
                const auto stored_title = text(*existing, 3);
                existing.reset();
                if (!db_->query(R"SQL(
                    SELECT 1 FROM lim_account_member WHERE conversation = $1 AND account = $2
                )SQL",
                                {blob(id), blob(account)})
                         ->next()) {
                    if (const auto capacity = check_account_capacity(account); !capacity) {
                        return std::unexpected(capacity.error());
                    }
                    db_->exec(R"SQL(
                        INSERT INTO lim_account_member(conversation, account, joined_after)
                        VALUES ($1, $2, 0)
                    )SQL",
                              {blob(id), blob(account)});
                }
                return ConversationSummary{
                    id, floor, last_seq, kind_owned, stored_title, conversation_members(id), true};
            }
            existing.reset();
            if (const auto capacity = check_account_capacity(account); !capacity) {
                return std::unexpected(capacity.error());
            }
            if (initial_json.size() > kMessageBytes) {
                return fail(Error::PayloadTooLarge);
            }
            const Sequence initial_seq = initial_json.empty() ? 0 : 1;
            db_->exec(R"SQL(
                INSERT INTO lim_conversation(id, last_seq, retained_after, kind, title, direct_key,
                                             created_by)
                VALUES ($1, $2, 0, $3, $4, $5, $6)
            )SQL",
                      {blob(new_id), initial_seq, view(kind_owned), view(title_owned), view(key),
                       blob(account)});
            db_->exec(R"SQL(
                INSERT INTO lim_account_member(conversation, account, joined_after)
                VALUES ($1, $2, 0) ON CONFLICT DO NOTHING
            )SQL",
                      {blob(new_id), blob(account)});
            if (!initial_json.empty()) {
                const auto payload =
                    std::as_bytes(std::span(initial_json.data(), initial_json.size()));
                db_->exec(R"SQL(
                    INSERT INTO lim_event(conversation, seq, device, client_key, format, payload, created_at)
                    VALUES ($1, 1, $2, $3, $4, $5, $6)
                )SQL",
                          {blob(new_id), blob(kSystemDevice), blob(initial_key), kJson, payload,
                           unix_now()});
            }
            return ConversationSummary{new_id,     0,           initial_seq,
                                       kind_owned, title_owned, conversation_members(new_id),
                                       true};
        };

        const auto self_room = ensure_room("self:" + account_hex, self_conversation, "self",
                                           names.self_title, self_event_key, self_welcome_json);
        if (!self_room) {
            return std::unexpected(self_room.error());
        }
        const auto system_room = ensure_room("system:" + account_hex, system_conversation, "system",
                                             names.system_title, system_event_key, welcome_json);
        if (!system_room) {
            return std::unexpected(system_room.error());
        }
        return DefaultRooms{*self_room, *system_room};
    });
}

Result<void> SqlStore::append_system_notice(Id account, Id client_message_id,
                                            std::string_view json_payload) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (json_payload.empty() || json_payload.size() > kMessageBytes) {
            return fail(Error::InvalidArgument);
        }
        const auto key = "system:" + hex_id(account);
        auto room = db_->query(R"SQL(
            SELECT id, last_seq FROM lim_conversation
            WHERE direct_key = $1 AND created_by = $2 AND kind = 'system' AND profile = 'host'
        )SQL",
                               {view(key), blob(account)});
        if (!room->next()) {
            return {};
        }
        const auto conversation = decode_id(room->bytes(0));
        if (room->integer(1) == std::numeric_limits<Sequence>::max()) {
            return fail(Error::Overloaded);
        }
        const auto seq = room->integer(1) + 1;
        room.reset();
        const auto payload = std::as_bytes(std::span(json_payload.data(), json_payload.size()));
        db_->exec(R"SQL(
            INSERT INTO lim_event(conversation, seq, device, client_key, format, payload, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
        )SQL",
                  {blob(conversation), seq, blob(kSystemDevice), blob(client_message_id), kJson,
                   payload, unix_now()});
        db_->exec("UPDATE lim_conversation SET last_seq = $2 WHERE id = $1",
                  {blob(conversation), seq});
        return {};
    });
}

Result<std::vector<AccountProfile>> SqlStore::list_contacts(const Session& session) {
    return transact(TransactionMode::Read, [&]() -> Result<std::vector<AccountProfile>> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        auto rows = db_->query(R"SQL(
            SELECT a.id, a.username, a.display_name
            FROM lim_contact c JOIN lim_account a ON a.id = c.contact
            WHERE c.owner = $1 AND a.username IS NOT NULL
            ORDER BY a.display_name, a.username
        )SQL",
                               {blob(session.account)});
        std::vector<AccountProfile> contacts;
        while (rows->next()) {
            contacts.push_back({decode_id(rows->bytes(0)), text(*rows, 1), text(*rows, 2)});
        }
        return contacts;
    });
}

Result<AccountProfile> SqlStore::add_contact(const Session& session, Id target, Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<AccountProfile> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if (target == session.account) {
            return fail(Error::InvalidArgument);
        }
        auto found = db_->query(R"SQL(
            SELECT id, username, display_name FROM lim_account
            WHERE id = $1 AND username IS NOT NULL
        )SQL",
                                {blob(target)});
        if (!found->next()) {
            return fail(Error::NotFoundOrForbidden);
        }
        AccountProfile profile{decode_id(found->bytes(0)), text(*found, 1), text(*found, 2)};
        found.reset();
        db_->exec(R"SQL(
            INSERT INTO lim_contact(owner, contact, created_at, updated_at)
            VALUES ($1, $2, $3, $3) ON CONFLICT DO NOTHING
        )SQL",
                  {blob(session.account), blob(target), now});
        return profile;
    });
}

Result<void> SqlStore::remove_contact(const Session& session, Id target) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (const auto auth = authenticate(session); !auth) {
            return auth;
        }
        db_->exec("DELETE FROM lim_contact WHERE owner = $1 AND contact = $2",
                  {blob(session.account), blob(target)});
        return {};
    });
}

} // namespace lim::storage_detail
