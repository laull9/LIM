module;
#include <algorithm>
#include <cstddef>
#include <expected>
#include <initializer_list>
#include <memory>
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

namespace {
constexpr Sequence kMaxMediaChunks = 64;

Result<void> allow_media_upload(const Room& room) {
    if (room.kind == "system") {
        return fail(Error::NotFoundOrForbidden);
    }
    if (room.group_instance_id && room.rekey_required) {
        return fail(Error::RekeyRequired);
    }
    return {};
}
} // namespace

Result<MediaMeta> SqlStore::put_media_single(const Session& session, Id conversation, Id media_id,
                                             std::string_view mime_type, std::string_view filename,
                                             std::span<const std::byte> data, Sequence now) {
    return write_room(conversation, [&]() -> Result<MediaMeta> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (const auto allowed = allow_media_upload(*room); !allowed) {
            return std::unexpected(allowed.error());
        }
        if (data.empty() || mime_type.empty() || mime_type.size() > 128 || filename.size() > 255) {
            return fail(Error::InvalidArgument);
        }
        if (data.size() > kMediaMaxChunkBytes) {
            return fail(Error::PayloadTooLarge);
        }
        const std::string mime_owned(mime_type);
        const std::string name_owned(filename);
        const auto size = static_cast<Sequence>(data.size());
        db_->exec(R"SQL(
            INSERT INTO lim_media(id, conversation, uploader_account, uploader_device,
                                  mime_type, filename, size_bytes, complete, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8)
        )SQL",
                  {blob(media_id), blob(conversation), blob(session.account), blob(session.device),
                   view(mime_owned), view(name_owned), size, now});
        db_->exec(R"SQL(
            INSERT INTO lim_media_chunk(media, chunk_index, content) VALUES ($1, 0, $2)
        )SQL",
                  {blob(media_id), data});
        return MediaMeta{media_id, conversation, mime_owned, name_owned, size, now};
    });
}

Result<void> SqlStore::create_media_upload(const Session& session, Id conversation, Id media_id,
                                           std::string_view mime_type, std::string_view filename,
                                           Sequence now) {
    return write_room(conversation, [&]() -> Result<void> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (const auto allowed = allow_media_upload(*room); !allowed) {
            return std::unexpected(allowed.error());
        }
        if (mime_type.empty() || mime_type.size() > 128 || filename.size() > 255) {
            return fail(Error::InvalidArgument);
        }
        const std::string mime_owned(mime_type);
        const std::string name_owned(filename);
        db_->exec(R"SQL(
            INSERT INTO lim_media(id, conversation, uploader_account, uploader_device,
                                  mime_type, filename, size_bytes, complete, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, 0, 0, $7)
        )SQL",
                  {blob(media_id), blob(conversation), blob(session.account), blob(session.device),
                   view(mime_owned), view(name_owned), now});
        return {};
    });
}

Result<void> SqlStore::put_media_chunk(const Session& session, Id conversation, Id media_id,
                                       Sequence chunk_index, std::span<const std::byte> data) {
    return write_room(conversation, [&]() -> Result<void> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (const auto allowed = allow_media_upload(*room); !allowed) {
            return std::unexpected(allowed.error());
        }
        if (chunk_index < 0 || chunk_index >= kMaxMediaChunks || data.empty()) {
            return fail(Error::InvalidArgument);
        }
        if (data.size() > kMediaMaxChunkBytes) {
            return fail(Error::PayloadTooLarge);
        }
        auto media = db_->query(R"SQL(
            SELECT uploader_account, uploader_device, complete FROM lim_media
            WHERE id = $1 AND conversation = $2
        )SQL",
                                {blob(media_id), blob(conversation)});
        if (!media->next() || decode_id(media->bytes(0)) != session.account ||
            (room->group_instance_id && decode_id(media->bytes(1)) != session.device) ||
            media->integer(2) != 0) {
            return fail(Error::NotFoundOrForbidden);
        }
        media.reset();
        auto totals = db_->query(R"SQL(
            SELECT CAST(COALESCE(SUM(length(content)), 0) AS BIGINT)
            FROM lim_media_chunk WHERE media = $1 AND chunk_index <> $2
        )SQL",
                                 {blob(media_id), chunk_index});
        if (!totals->next()) {
            return fail(Error::TemporarilyUnavailable);
        }
        const auto existing_bytes = totals->integer(0);
        totals.reset();
        if (existing_bytes + static_cast<Sequence>(data.size()) >
            static_cast<Sequence>(kMediaMaxBytes)) {
            return fail(Error::PayloadTooLarge);
        }
        db_->exec(R"SQL(
            INSERT INTO lim_media_chunk(media, chunk_index, content) VALUES ($1, $2, $3)
            ON CONFLICT (media, chunk_index) DO UPDATE SET content = EXCLUDED.content
        )SQL",
                  {blob(media_id), chunk_index, data});
        return {};
    });
}

Result<MediaMeta> SqlStore::complete_media_upload(const Session& session, Id conversation,
                                                  Id media_id, Sequence expected_chunks) {
    return write_room(conversation, [&]() -> Result<MediaMeta> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (const auto allowed = allow_media_upload(*room); !allowed) {
            return std::unexpected(allowed.error());
        }
        if (expected_chunks <= 0 || expected_chunks > kMaxMediaChunks) {
            return fail(Error::InvalidArgument);
        }
        auto media = db_->query(R"SQL(
            SELECT uploader_account, uploader_device, mime_type, filename, created_at,
                   complete, size_bytes
            FROM lim_media WHERE id = $1 AND conversation = $2
        )SQL",
                                {blob(media_id), blob(conversation)});
        if (!media->next() || decode_id(media->bytes(0)) != session.account ||
            (room->group_instance_id && decode_id(media->bytes(1)) != session.device)) {
            return fail(Error::NotFoundOrForbidden);
        }
        const auto mime_type = text(*media, 2);
        const auto filename = text(*media, 3);
        const auto created_at = media->integer(4);
        const auto already_complete = media->integer(5) != 0;
        const auto saved_size = media->integer(6);
        media.reset();
        if (already_complete) {
            return MediaMeta{media_id, conversation, mime_type, filename, saved_size, created_at};
        }
        auto stats = db_->query(R"SQL(
            SELECT COUNT(*),
                   COALESCE(MIN(chunk_index), CAST(-1 AS BIGINT)),
                   COALESCE(MAX(chunk_index), CAST(-1 AS BIGINT)),
                   CAST(COALESCE(SUM(length(content)), 0) AS BIGINT)
            FROM lim_media_chunk WHERE media = $1
        )SQL",
                                {blob(media_id)});
        if (!stats->next()) {
            return fail(Error::InvalidArgument);
        }
        const auto count = stats->integer(0);
        const auto min_idx = stats->integer(1);
        const auto max_idx = stats->integer(2);
        const auto total_bytes = stats->integer(3);
        stats.reset();
        if (count != expected_chunks || min_idx != 0 || max_idx != expected_chunks - 1 ||
            total_bytes <= 0 || total_bytes > static_cast<Sequence>(kMediaMaxBytes)) {
            return fail(Error::InvalidArgument);
        }
        db_->exec("UPDATE lim_media SET complete = 1, size_bytes = $2 WHERE id = $1",
                  {blob(media_id), total_bytes});
        return MediaMeta{media_id, conversation, mime_type, filename, total_bytes, created_at};
    });
}

Result<MediaUploadProgress> SqlStore::media_upload_progress(const Session& session, Id conversation,
                                                           Id media_id) {
    return transact(TransactionMode::Read, [&]() -> Result<MediaUploadProgress> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (const auto allowed = allow_media_upload(*room); !allowed) {
            return std::unexpected(allowed.error());
        }
        auto media = db_->query(R"SQL(
            SELECT uploader_account, uploader_device, complete FROM lim_media
            WHERE id = $1 AND conversation = $2
        )SQL", {blob(media_id), blob(conversation)});
        if (!media->next() || decode_id(media->bytes(0)) != session.account ||
            (room->group_instance_id && decode_id(media->bytes(1)) != session.device)) {
            return fail(Error::NotFoundOrForbidden);
        }
        MediaUploadProgress progress{media->integer(2) != 0, {}};
        media.reset();
        auto chunks = db_->query(R"SQL(
            SELECT chunk_index FROM lim_media_chunk WHERE media = $1 ORDER BY chunk_index
        )SQL", {blob(media_id)});
        while (chunks->next()) {
            progress.received.push_back(chunks->integer(0));
        }
        return progress;
    });
}

Result<MediaMeta> SqlStore::media_meta(Id conversation, Id media_id) {
    auto media = db_->query(R"SQL(
        SELECT mime_type, filename, size_bytes, created_at
        FROM lim_media WHERE id = $1 AND conversation = $2 AND complete = 1
    )SQL",
                            {blob(media_id), blob(conversation)});
    if (!media->next()) {
        return fail(Error::NotFoundOrForbidden);
    }
    return MediaMeta{media_id,        conversation,      text(*media, 0),
                     text(*media, 1), media->integer(2), media->integer(3)};
}

Result<MediaMeta> SqlStore::get_media_meta(const Session& session, Id conversation, Id media_id) {
    return transact(TransactionMode::Read, [&]() -> Result<MediaMeta> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (room->kind == "system") {
            return fail(Error::NotFoundOrForbidden);
        }
        return media_meta(conversation, media_id);
    });
}

Result<std::vector<std::byte>> SqlStore::media_range(const MediaMeta& meta, Sequence offset,
                                                     Sequence length) {
    if (offset < 0 || length < 0 || offset > meta.size_bytes || length > meta.size_bytes - offset) {
        return fail(Error::InvalidArgument);
    }
    std::vector<std::byte> content;
    if (length == 0) {
        return content;
    }
    const auto end = offset + length;
    content.reserve(static_cast<std::size_t>(length));
    auto rows = db_->query(R"SQL(
        WITH sizes AS (
            SELECT chunk_index, length(content) AS size_bytes
            FROM lim_media_chunk WHERE media = $1
        ), offsets AS (
            SELECT chunk_index, size_bytes,
                   CAST(SUM(size_bytes) OVER (ORDER BY chunk_index) AS BIGINT) AS end_offset
            FROM sizes
        )
        SELECT o.end_offset - o.size_bytes, c.content
        FROM offsets o JOIN lim_media_chunk c ON c.media = $1 AND c.chunk_index = o.chunk_index
        WHERE o.end_offset > $2 AND o.end_offset - o.size_bytes < $3 ORDER BY o.chunk_index
    )SQL",
                           {blob(meta.id), offset, end});
    while (rows->next()) {
        const auto begin = rows->integer(0);
        const auto chunk = rows->bytes(1);
        const auto first = std::max(offset - begin, Sequence{0});
        const auto last = std::min(end - begin, static_cast<Sequence>(chunk.size()));
        const auto slice =
            chunk.subspan(static_cast<std::size_t>(first), static_cast<std::size_t>(last - first));
        content.insert(content.end(), slice.begin(), slice.end());
    }
    if (content.size() != static_cast<std::size_t>(length)) {
        throw DatabaseError{};
    }
    return content;
}

Result<std::vector<std::byte>> SqlStore::read_media_range(const Session& session, Id conversation,
                                                          Id media_id, Sequence offset,
                                                          Sequence length) {
    return transact(TransactionMode::Read, [&]() -> Result<std::vector<std::byte>> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (room->kind == "system") {
            return fail(Error::NotFoundOrForbidden);
        }
        const auto meta = media_meta(conversation, media_id);
        if (!meta) {
            return std::unexpected(meta.error());
        }
        return media_range(*meta, offset, length);
    });
}

Result<StoredMedia> SqlStore::get_media(const Session& session, Id conversation, Id media_id) {
    return transact(TransactionMode::Read, [&]() -> Result<StoredMedia> {
        const auto room = authorized_room(session, conversation);
        if (!room) {
            return std::unexpected(room.error());
        }
        if (room->kind == "system") {
            return fail(Error::NotFoundOrForbidden);
        }
        auto meta = media_meta(conversation, media_id);
        if (!meta) {
            return std::unexpected(meta.error());
        }
        auto bytes = media_range(*meta, 0, meta->size_bytes);
        if (!bytes) {
            return std::unexpected(bytes.error());
        }
        return StoredMedia{std::move(*meta), std::move(*bytes)};
    });
}

Result<void> SqlStore::cleanup_stale_media_uploads(Sequence older_than) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (older_than < 0) {
            return fail(Error::InvalidArgument);
        }
        db_->exec("DELETE FROM lim_media WHERE complete = 0 AND created_at < $1", {older_than});
        return {};
    });
}

} // namespace lim::storage_detail
