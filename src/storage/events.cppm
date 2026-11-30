module;
#include <algorithm>
#include <cstddef>
#include <expected>
#include <initializer_list>
#include <limits>
#include <memory>
#include <optional>
#include <ranges>
#include <span>
#include <string>
#include <variant>

module lim.storage;
import :store_internal;
import :database;

namespace lim::storage_detail {

namespace {

std::optional<Sequence> encode_format(HostContent format) {
    switch (format) {
    case HostContent::Text:
        return kText;
    case HostContent::Json:
        return kJson;
    case HostContent::Binary:
        return kBinary;
    }
    return std::nullopt;
}

HostContent decode_format(Sequence format) {
    switch (format) {
    case kText:
        return HostContent::Text;
    case kJson:
        return HostContent::Json;
    case kBinary:
        return HostContent::Binary;
    default:
        throw DatabaseError{};
    }
}

} // namespace

Result<void> SqlStore::expire_through(Id conversation, Sequence through) {
    return write_room(conversation, [&]() -> Result<void> {
        auto rows =
            db_->query("SELECT last_seq, retained_after FROM lim_conversation WHERE id = $1",
                       {blob(conversation)});
        if (!rows->next()) {
            return fail(Error::NotFoundOrForbidden);
        }
        if (through < 0 || through > rows->integer(0)) {
            return fail(Error::InvalidArgument);
        }
        const auto floor = rows->integer(1);
        rows.reset();
        if (through > floor) {
            db_->exec("UPDATE lim_event SET payload = NULL, commit_intent = NULL "
                      "WHERE conversation = $1 AND seq > $2 AND seq <= $3",
                      {blob(conversation), floor, through});
            db_->exec("UPDATE lim_conversation SET retained_after = $2 WHERE id = $1",
                      {blob(conversation), through});
        }
        return {};
    });
}

Result<void> SqlStore::expire_before(Sequence cutoff_timestamp) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (cutoff_timestamp < 0) {
            return fail(Error::InvalidArgument);
        }
        // The first unexpired event bounds each prefix, even if wall-clock time moved
        // backwards or a caller submitted a control event with an older timestamp.
        db_->exec(R"SQL(
            UPDATE lim_conversation SET retained_after = COALESCE((
                SELECT MIN(e.seq) - 1 FROM lim_event e
                WHERE e.conversation = lim_conversation.id
                  AND e.seq > lim_conversation.retained_after AND e.created_at >= $1
            ), last_seq)
            WHERE last_seq > retained_after
        )SQL",
                  {cutoff_timestamp});
        db_->exec(R"SQL(
            UPDATE lim_event SET payload = NULL, commit_intent = NULL
            WHERE payload IS NOT NULL AND seq <= (
                SELECT retained_after FROM lim_conversation WHERE id = lim_event.conversation
            )
        )SQL");
        return {};
    });
}

Result<std::optional<Receipt>>
SqlStore::replay_event(const Session& session, Id conversation, Id client_key, const Room& room,
                       EventKind kind, std::optional<Sequence> format, Bytes payload,
                       std::optional<MlsMessage> mls, Bytes commit_intent) {
    auto previous = db_->query(R"SQL(
        SELECT seq, format, payload, kind, group_instance_id, epoch, commit_intent FROM lim_event
        WHERE conversation = $1 AND device = $2 AND client_key = $3
    )SQL",
                               {blob(conversation), blob(session.device), blob(client_key)});
    if (!previous->next()) {
        return std::nullopt;
    }
    const auto seq = previous->integer(0);
    if (seq <= room.joined_after) {
        return fail(Error::NotFoundOrForbidden);
    }
    const auto saved_payload = previous->bytes(2);
    if (saved_payload.empty()) {
        return fail(Error::IdempotencyExpired, seq);
    }
    if (!format || *format != previous->integer(1) ||
        static_cast<Sequence>(kind) != previous->integer(3) ||
        !std::ranges::equal(saved_payload, payload)) {
        return fail(Error::IdempotencyConflict);
    }
    if (mls && (optional_id(previous->bytes(4)) != mls->group_instance ||
                previous->integer(5) != mls->epoch)) {
        return fail(Error::IdempotencyConflict);
    }
    if (kind == EventKind::MlsCommit && !std::ranges::equal(previous->bytes(6), commit_intent)) {
        return fail(Error::IdempotencyConflict);
    }
    return Receipt{seq, true};
}

Result<Receipt> SqlStore::append(const Session& session, const Append& cmd) {
    return write_room(cmd.conversation, [&]() -> Result<Receipt> {
        const auto room = authorized_room(session, cmd.conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (room->kind == "system") {
            return fail(Error::NotFoundOrForbidden);
        }
        if (room->kind == "direct") {
            const auto peer = direct_peer(cmd.conversation, session.account);
            if (!peer || has_block(session.account, *peer)) {
                return fail(Error::NotFoundOrForbidden);
            }
        }
        if (cmd.payload.empty()) {
            return fail(Error::InvalidArgument);
        }
        if (cmd.payload.size() > kMessageBytes) {
            return fail(Error::PayloadTooLarge);
        }
        const auto* mls = std::get_if<MlsMessage>(&cmd.format);
        const auto encoded =
            mls ? std::optional(kMls) : encode_format(std::get<HostContent>(cmd.format));
        const auto replay = replay_event(session, cmd.conversation, cmd.client_message_id, *room,
                                         EventKind::Message, encoded, cmd.payload,
                                         mls ? std::optional(*mls) : std::nullopt);
        if (!replay) {
            return std::unexpected(replay.error());
        }
        if (*replay) {
            return **replay;
        }
        if (room->group_instance_id.has_value() != (mls != nullptr)) {
            return fail(Error::ProfileMismatch);
        }
        if (!encoded) {
            return fail(Error::InvalidArgument);
        }
        if (mls && room->rekey_required) {
            return fail(Error::RekeyRequired);
        }
        if (mls && (mls->group_instance != room->group_instance_id || mls->epoch != room->epoch)) {
            return fail(Error::EpochConflict);
        }
        if (room->last_seq == std::numeric_limits<Sequence>::max()) {
            return fail(Error::Overloaded);
        }
        const auto seq = room->last_seq + 1;
        const auto created_at = unix_now();
        db_->exec(R"SQL(
            INSERT INTO lim_event(conversation, seq, device, client_key, format, payload,
                                  created_at, group_instance_id, epoch)
            SELECT id, $2, $3, $4, $5, $6, $7, group_instance_id,
                   CASE WHEN profile = 'mls' THEN epoch END
            FROM lim_conversation WHERE id = $1
        )SQL",
                  {blob(cmd.conversation), seq, blob(session.device), blob(cmd.client_message_id),
                   *encoded, cmd.payload, created_at});
        db_->exec("UPDATE lim_conversation SET last_seq = $2 WHERE id = $1",
                  {blob(cmd.conversation), seq});
        return Receipt{seq, false};
    });
}

Result<Page> SqlStore::read(const Session& session, const Read& query) {
    return transact(TransactionMode::Read, [&]() -> Result<Page> {
        const auto room = authorized_room(session, query.conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        const auto up_to = query.up_to.value_or(room->last_seq);
        if (query.after < 0 || up_to < query.after || up_to > room->last_seq) {
            return fail(Error::InvalidArgument);
        }
        const auto floor = std::max(room->retained_after, room->joined_after);
        if (query.after < floor) {
            return fail(Error::CursorExpired, floor);
        }
        Page page{up_to, {}};
        if (up_to == query.after) {
            return page;
        }
        constexpr auto overhead = static_cast<Sequence>(kHeaderBytes + 8);
        auto rows = db_->query(R"SQL(
            WITH candidates AS (
                SELECT seq, length(payload) AS payload_bytes
                FROM lim_event WHERE conversation = $1 AND seq > $2 AND seq <= $3
                ORDER BY seq LIMIT $4
            ), sized AS (
                SELECT seq, SUM(payload_bytes + $5) OVER (ORDER BY seq) AS page_bytes
                FROM candidates
            )
            SELECT e.seq, e.device, e.client_key, e.format, e.payload,
                   d.account, COALESCE(a.username, ''), COALESCE(a.display_name, ''),
                   e.kind, e.group_instance_id, e.epoch, e.created_at
            FROM sized JOIN lim_event e ON e.conversation = $1 AND e.seq = sized.seq
            JOIN lim_device d ON d.id = e.device
            LEFT JOIN lim_account a ON a.id = d.account
            WHERE sized.page_bytes <= $6 ORDER BY e.seq
        )SQL",
                               {blob(query.conversation), query.after, up_to,
                                static_cast<Sequence>(kPageEvents), overhead,
                                static_cast<Sequence>(kPageBytes)});
        page.events.reserve(static_cast<std::size_t>(
            std::min(up_to - query.after, static_cast<Sequence>(kPageEvents))));
        while (rows->next()) {
            const auto payload = rows->bytes(4);
            const auto format = rows->integer(3);
            const auto kind = static_cast<EventKind>(rows->integer(8));
            const MessageFormat decoded =
                format == kMls
                    ? MessageFormat(MlsMessage{decode_id(rows->bytes(9)), rows->integer(10)})
                    : MessageFormat(decode_format(format));
            page.events.push_back({rows->integer(0),
                                   decode_id(rows->bytes(1)),
                                   decode_id(rows->bytes(2)),
                                   kind,
                                   decoded,
                                   {payload.begin(), payload.end()},
                                   decode_id(rows->bytes(5)),
                                   text(*rows, 6),
                                   text(*rows, 7),
                                   rows->integer(11)});
        }
        return page;
    });
}

} // namespace lim::storage_detail
