module;
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <expected>
#include <initializer_list>
#include <limits>
#include <memory>
#include <optional>
#include <ranges>
#include <span>
#include <string_view>
#include <variant>
#include <vector>

module lim.storage;
import :store_internal;
import :database;

namespace lim::storage_detail {
namespace {

constexpr std::size_t kMaxDevicesPerChange = 1024;

bool valid_ids(std::span<const Id> ids, std::size_t limit) {
    if (ids.size() > limit) {
        return false;
    }
    std::vector<Id> sorted(ids.begin(), ids.end());
    std::ranges::sort(sorted, {}, &Id::bytes);
    return (sorted.empty() || sorted.front() != Id{}) &&
           std::ranges::adjacent_find(sorted) == sorted.end();
}

Result<void> validate_welcomes(std::span<const WelcomeUpload> welcomes) {
    if (welcomes.size() > kMaxDevicesPerChange) {
        return fail(Error::InvalidArgument);
    }
    std::vector<Id> recipients;
    std::size_t bytes = 0;
    for (const auto& welcome : welcomes) {
        if (welcome.welcome_bytes.empty()) {
            return fail(Error::InvalidArgument);
        }
        if (welcome.welcome_bytes.size() > kControlBytes - bytes) {
            return fail(Error::PayloadTooLarge);
        }
        bytes += welcome.welcome_bytes.size();
        recipients.push_back(welcome.device);
    }
    if (!valid_ids(recipients, kMaxDevicesPerChange)) {
        return fail(Error::InvalidArgument);
    }
    return {};
}

void append_length(std::vector<std::byte>& intent, std::size_t size) {
    const auto value = static_cast<std::uint64_t>(size);
    for (int shift = 56; shift >= 0; shift -= 8) {
        intent.push_back(static_cast<std::byte>((value >> shift) & 0xff));
    }
}

std::vector<std::byte> encode_intent(std::span<const Id> add_accounts,
                                     std::span<const Id> remove_accounts,
                                     std::span<const Id> remove_devices,
                                     std::span<const WelcomeUpload> welcomes) {
    std::vector<std::byte> intent;
    for (const auto ids : {add_accounts, remove_accounts, remove_devices}) {
        append_length(intent, ids.size());
        for (const auto id : ids) {
            intent.insert(intent.end(), id.bytes.begin(), id.bytes.end());
        }
    }
    append_length(intent, welcomes.size());
    for (const auto& welcome : welcomes) {
        intent.insert(intent.end(), welcome.device.bytes.begin(), welcome.device.bytes.end());
        append_length(intent, welcome.welcome_bytes.size());
        intent.insert(intent.end(), welcome.welcome_bytes.begin(), welcome.welcome_bytes.end());
    }
    return intent;
}

bool has_enrolled_device(Database& db, Id conversation, Id account) {
    return db
        .query(R"SQL(
        SELECT 1 FROM lim_member m JOIN lim_device d ON d.id = m.device
        WHERE m.conversation = $1 AND d.account = $2 AND d.revoked = 0 LIMIT 1
    )SQL",
               {blob(conversation), blob(account)})
        ->next();
}

} // namespace

Result<void> SqlStore::enroll_mls_device(Id conversation, Id device, Sequence epoch,
                                         Sequence join_seq, Bytes welcome, Sequence now) {
    if (!db_->query(R"SQL(
        SELECT 1 FROM lim_device d JOIN lim_device_cert c ON d.id = c.device AND d.account = c.account
        JOIN lim_account_member a ON a.account = d.account AND a.conversation = $1
        WHERE d.id = $2 AND d.revoked = 0 AND c.expires_at > $3
    )SQL",
                    {blob(conversation), blob(device), now})
             ->next()) {
        return fail(Error::NotFoundOrForbidden);
    }
    if (!db_->query(R"SQL(
        INSERT INTO lim_member(conversation, device, joined_after) VALUES ($1, $2, $3)
        ON CONFLICT DO NOTHING RETURNING device
    )SQL",
                    {blob(conversation), blob(device), join_seq})
             ->next()) {
        return fail(Error::IdempotencyConflict);
    }
    if (!welcome.empty()) {
        db_->exec(R"SQL(
            INSERT INTO lim_mls_welcome(conversation, epoch, device, welcome_bytes, join_seq,
                                        created_at)
            VALUES ($1, $2, $3, $4, $5, $6)
        )SQL",
                  {blob(conversation), epoch, blob(device), welcome, join_seq, now});
    }
    return {};
}

Result<ConversationSummary> SqlStore::create_mls_conversation(
    const Session& session, Id conversation, Id client_create_key, std::span<const Id> targets,
    std::string_view kind, std::string_view title, std::string_view direct_key,
    Id group_instance_id, std::span<const WelcomeUpload> welcomes, Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<ConversationSummary> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if (kind == "direct" && targets.size() == 1 &&
            !allows_direct(session.account, targets.front())) {
            return fail(Error::NotFoundOrForbidden);
        }
        auto existing = db_->query(R"SQL(
            SELECT id FROM lim_conversation WHERE created_by = $1 AND client_create_key = $2
        )SQL",
                                   {blob(session.account), blob(client_create_key)});
        if (existing->next()) {
            const auto id = decode_id(existing->bytes(0));
            existing.reset();
            return summary_for_start(session, id);
        }
        existing.reset();
        if (conversation == Id{} || client_create_key == Id{} || group_instance_id == Id{} ||
            (kind != "direct" && kind != "group") || now < 0 || direct_key.starts_with("system:") ||
            direct_key.starts_with("self:") || !valid_ids(targets, kMaxAccountConversations - 1)) {
            return fail(Error::InvalidArgument);
        }
        if (const auto valid = validate_welcomes(welcomes); !valid) {
            return std::unexpected(valid.error());
        }
        std::vector<Id> members{session.account};
        for (const auto account : targets) {
            if (account != session.account) {
                members.push_back(account);
            }
        }
        if (kind == "direct" && members.size() != 2) {
            return fail(Error::InvalidArgument);
        }
        if (!direct_key.empty()) {
            auto direct = db_->query(R"SQL(
                SELECT a.account FROM lim_conversation c
                LEFT JOIN lim_account_member a ON a.conversation = c.id AND a.account = $2
                WHERE c.direct_key = $1
            )SQL",
                                     {direct_key, blob(session.account)});
            if (direct->next()) {
                return fail(direct->bytes(0).empty() ? Error::NotFoundOrForbidden
                                                     : Error::IdempotencyConflict);
            }
        }
        for (const auto account : members) {
            if (const auto valid = validate_member_account(account); !valid) {
                return std::unexpected(valid.error());
            }
            if (const auto capacity = check_account_capacity(account); !capacity) {
                return std::unexpected(capacity.error());
            }
        }
        if (!db_->query(R"SQL(
            INSERT INTO lim_conversation(id, kind, title, direct_key, created_by, profile,
                                         group_instance_id, client_create_key)
            VALUES ($1, $2, $3, NULLIF($4, ''), $5, 'mls', $6, $7)
            ON CONFLICT DO NOTHING RETURNING id
        )SQL",
                        {blob(conversation), kind, title, direct_key, blob(session.account),
                         blob(group_instance_id), blob(client_create_key)})
                 ->next()) {
            return fail(Error::IdempotencyConflict);
        }
        for (const auto account : members) {
            db_->exec(R"SQL(
                INSERT INTO lim_account_member(conversation, account, joined_after)
                VALUES ($1, $2, 0)
            )SQL",
                      {blob(conversation), blob(account)});
        }
        if (const auto enrolled = enroll_mls_device(conversation, session.device, 0, 0, {}, now);
            !enrolled) {
            return std::unexpected(enrolled.error());
        }
        for (const auto& welcome : welcomes) {
            const auto enrolled =
                enroll_mls_device(conversation, welcome.device, 0, 0, welcome.welcome_bytes, now);
            if (!enrolled) {
                return std::unexpected(enrolled.error());
            }
        }
        for (const auto account : members) {
            if (!has_enrolled_device(*db_, conversation, account)) {
                return fail(Error::InvalidArgument);
            }
        }
        return summary_for(session, conversation);
    });
}

Result<MlsCommitReceipt>
SqlStore::commit_mls_change(const Session& session, Id conversation, Id client_message_id,
                            Id group_instance_id, Sequence expected_epoch, Bytes commit_payload,
                            std::span<const Id> add_accounts, std::span<const Id> remove_accounts,
                            std::span<const Id> remove_devices,
                            std::span<const WelcomeUpload> welcomes, Sequence now) {
    return write_room(conversation, [&]() -> Result<MlsCommitReceipt> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (commit_payload.empty() || now < 0 ||
            !valid_ids(add_accounts, kMaxAccountConversations) ||
            !valid_ids(remove_accounts, kMaxAccountConversations) ||
            !valid_ids(remove_devices, kMaxDevicesPerChange)) {
            return fail(Error::InvalidArgument);
        }
        if (commit_payload.size() > kControlBytes) {
            return fail(Error::PayloadTooLarge);
        }
        if (const auto valid = validate_welcomes(welcomes); !valid) {
            return std::unexpected(valid.error());
        }
        const auto intent = encode_intent(add_accounts, remove_accounts, remove_devices, welcomes);
        const auto replay = replay_event(session, conversation, client_message_id, *room,
                                         EventKind::MlsCommit, kMls, commit_payload,
                                         MlsMessage{group_instance_id, expected_epoch}, intent);
        if (!replay) {
            return std::unexpected(replay.error());
        }
        if (*replay) {
            return MlsCommitReceipt{(**replay).seq, true, room->rekey_required};
        }
        if (!room->group_instance_id) {
            return fail(Error::ProfileMismatch);
        }
        if (room->group_instance_id != group_instance_id || room->epoch != expected_epoch) {
            return fail(Error::EpochConflict);
        }
        if (room->last_seq == std::numeric_limits<Sequence>::max() ||
            room->epoch == std::numeric_limits<Sequence>::max()) {
            return fail(Error::Overloaded);
        }
        const auto seq = room->last_seq + 1;
        const auto next_epoch = room->epoch + 1;
        const bool owner = room->created_by == session.account;
        if ((!add_accounts.empty() && (!owner || room->kind == "direct")) ||
            std::ranges::any_of(remove_accounts, [&](Id account) {
                return room->created_by == account || (!owner && account != session.account);
            })) {
            return fail(Error::NotFoundOrForbidden);
        }
        if (std::ranges::any_of(add_accounts,
                                [&](Id account) {
                                    return std::ranges::find(remove_accounts, account) !=
                                           remove_accounts.end();
                                }) ||
            std::ranges::any_of(welcomes, [&](const WelcomeUpload& welcome) {
                return std::ranges::find(remove_devices, welcome.device) != remove_devices.end();
            })) {
            return fail(Error::InvalidArgument);
        }

        // Two rooms can add the same account concurrently. Lock quota owners in ID order.
        std::vector<Id> accounts_to_add(add_accounts.begin(), add_accounts.end());
        std::ranges::sort(accounts_to_add, {}, &Id::bytes);
        for (const auto account : accounts_to_add) {
            if (db_->is_postgres()) {
                db_->exec("SELECT id FROM lim_account WHERE id = $1 FOR NO KEY UPDATE",
                          {blob(account)});
            }
            if (const auto valid = validate_member_account(account); !valid) {
                return std::unexpected(valid.error());
            }
            if (const auto capacity = check_account_capacity(account); !capacity) {
                return std::unexpected(capacity.error());
            }
            if (!db_->query(R"SQL(
                INSERT INTO lim_account_member(conversation, account, joined_after)
                VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING account
            )SQL",
                            {blob(conversation), blob(account), seq})
                     ->next()) {
                return fail(Error::InvalidArgument);
            }
        }
        for (const auto device : remove_devices) {
            auto member = db_->query(R"SQL(
                SELECT d.account, d.revoked FROM lim_member m JOIN lim_device d ON d.id = m.device
                WHERE m.conversation = $1 AND m.device = $2
            )SQL",
                                     {blob(conversation), blob(device)});
            if (!member->next() || (!owner && member->integer(1) == 0 &&
                                    decode_id(member->bytes(0)) != session.account)) {
                return fail(Error::NotFoundOrForbidden);
            }
            member.reset();
            db_->exec("DELETE FROM lim_member WHERE conversation = $1 AND device = $2",
                      {blob(conversation), blob(device)});
        }
        for (const auto account : remove_accounts) {
            // Every leaf must be named in the Commit's device removals.
            if (db_->query(R"SQL(
                SELECT 1 FROM lim_member m JOIN lim_device d ON d.id = m.device
                WHERE m.conversation = $1 AND d.account = $2 LIMIT 1
            )SQL",
                           {blob(conversation), blob(account)})
                    ->next()) {
                return fail(Error::InvalidArgument);
            }
            if (!db_->query(R"SQL(
                DELETE FROM lim_account_member WHERE conversation = $1 AND account = $2
                RETURNING account
            )SQL",
                            {blob(conversation), blob(account)})
                     ->next()) {
                return fail(Error::NotFoundOrForbidden);
            }
        }
        for (const auto& welcome : welcomes) {
            if (!owner && !db_->query("SELECT 1 FROM lim_device WHERE id = $1 AND account = $2",
                                      {blob(welcome.device), blob(session.account)})
                               ->next()) {
                return fail(Error::NotFoundOrForbidden);
            }
            const auto enrolled = enroll_mls_device(conversation, welcome.device, next_epoch, seq,
                                                    welcome.welcome_bytes, now);
            if (!enrolled) {
                return std::unexpected(enrolled.error());
            }
        }
        for (const auto account : add_accounts) {
            if (!has_enrolled_device(*db_, conversation, account)) {
                return fail(Error::InvalidArgument);
            }
        }
        if (!db_->query(R"SQL(
            SELECT 1 FROM lim_member m JOIN lim_device d ON d.id = m.device
            WHERE m.conversation = $1 AND d.revoked = 0 LIMIT 1
        )SQL",
                        {blob(conversation)})
                 ->next()) {
            return fail(Error::InvalidArgument);
        }

        db_->exec(R"SQL(
            INSERT INTO lim_event(conversation, seq, device, client_key, format, payload, kind,
                                  group_instance_id, epoch, created_at, commit_intent)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        )SQL",
                  {blob(conversation), seq, blob(session.device), blob(client_message_id), kMls,
                   commit_payload, static_cast<Sequence>(EventKind::MlsCommit),
                   blob(group_instance_id), expected_epoch, now, Bytes(intent)});
        const auto updated = db_->query(R"SQL(
            UPDATE lim_conversation SET last_seq = $2, epoch = $3, rekey_required = CASE WHEN EXISTS (
                SELECT 1 FROM lim_member m JOIN lim_device d ON d.id = m.device
                WHERE m.conversation = $1 AND d.revoked = 1
            ) THEN 1 ELSE 0 END
            WHERE id = $1 RETURNING rekey_required
        )SQL",
                                        {blob(conversation), seq, next_epoch});
        if (!updated->next()) {
            throw DatabaseError{};
        }
        return MlsCommitReceipt{seq, false, updated->integer(0) != 0};
    });
}

Result<std::vector<MlsWelcome>> SqlStore::get_mls_welcomes(const Session& session,
                                                           Id conversation) {
    return transact(TransactionMode::Read, [&]() -> Result<std::vector<MlsWelcome>> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (!room->group_instance_id) {
            return fail(Error::ProfileMismatch);
        }
        std::vector<MlsWelcome> result;
        auto rows = db_->query(R"SQL(
            SELECT epoch, join_seq, welcome_bytes FROM lim_mls_welcome
            WHERE conversation = $1 AND device = $2 AND join_seq >= $3
            ORDER BY epoch DESC LIMIT 1
        )SQL",
                               {blob(conversation), blob(session.device), room->joined_after});
        if (rows->next()) {
            const auto welcome = rows->bytes(2);
            result.push_back({rows->integer(0),
                              rows->integer(1),
                              *room->group_instance_id,
                              {welcome.begin(), welcome.end()}});
        }
        return result;
    });
}

} // namespace lim::storage_detail
