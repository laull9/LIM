module;
#include <algorithm>
#include <chrono>
#include <cstddef>
#include <expected>
#include <filesystem>
#include <initializer_list>
#include <memory>
#include <optional>
#include <ranges>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <variant>

module lim.storage;
import :store_internal;
import :database;
import :schema;

namespace lim {
namespace storage_detail {

std::unexpected<Failure> fail(Error code, std::optional<Sequence> sequence) {
    return std::unexpected(Failure{code, sequence});
}

Bytes blob(const Id& id) { return std::as_bytes(std::span(id.bytes)); }

Bytes blob(const SecretDigest& digest) { return std::as_bytes(std::span(digest)); }

std::string_view view(const std::string& text) { return std::string_view(text); }

std::string text(Rows& rows, int column) { return std::string(rows.text(column)); }

Id decode_id(Bytes bytes) {
    Id id;
    if (bytes.size() != id.bytes.size()) {
        throw DatabaseError{};
    }
    std::ranges::copy(bytes, id.bytes.begin());
    return id;
}

std::optional<Id> optional_id(Bytes bytes) {
    return bytes.empty() ? std::nullopt : std::optional(decode_id(bytes));
}

Sequence unix_now() {
    return std::chrono::duration_cast<std::chrono::seconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

static void mark_revoked_mls_rooms(Database& db) {
    db.exec(R"SQL(
        UPDATE lim_conversation SET rekey_required = 1
        WHERE profile = 'mls' AND rekey_required = 0 AND EXISTS (
            SELECT 1 FROM lim_member m JOIN lim_device d ON d.id = m.device
            WHERE m.conversation = lim_conversation.id AND d.revoked = 1
        )
    )SQL");
}

namespace {

void apply_schema(Database& db, std::string sql) {
    const auto replace = [&sql](std::string_view from, std::string_view to) {
        for (auto pos = sql.find(from); pos != std::string::npos; pos = sql.find(from, pos)) {
            sql.replace(pos, from.size(), to);
            pos += to.size();
        }
    };
    if (db.is_postgres()) {
        replace("BLOB", "BYTEA");
        replace("INTEGER", "BIGINT");
    }
    replace("@strict@", db.is_postgres() ? "" : "STRICT");
    db.script(sql.c_str());
}

std::expected<void, StorageOpenError> initialize(Database& db, Id generation) {
    const auto postgres = db.is_postgres();
    if (!postgres) {
        // SQLite requires this before BEGIN to rebuild referenced tables. This
        // connection is discarded on failure, and integrity is checked before commit.
        db.script("PRAGMA foreign_keys=OFF");
    }
    Transaction transaction(db, TransactionMode::Migration);
    if (postgres) {
        db.exec("SELECT pg_advisory_xact_lock(1279872257)");
    }
    apply_schema(db, kMetadataSchema);
    auto rows = db.query("SELECT version, generation FROM lim_metadata WHERE singleton = 1", {});
    Sequence version = 3;
    if (rows->next()) {
        version = rows->integer(0);
        if (version < 1 || version > kSchemaVersion) {
            return std::unexpected(StorageOpenError::UnsupportedSchema);
        }
        if (decode_id(rows->bytes(1)) != generation) {
            return std::unexpected(StorageOpenError::GenerationMismatch);
        }
        rows.reset();
    } else {
        rows.reset();
        apply_schema(db, kSchemaV3);
        db.exec("INSERT INTO lim_metadata(singleton, version, generation) VALUES (1, $1, $2)",
                {version, blob(generation)});
    }

    if (version < kSchemaVersion) {
        if (version == 1) {
            apply_schema(db, kMigrationV2);
        }
        if (version <= 2) {
            apply_schema(db, postgres ? kMigrationV3Postgres : kMigrationV3Sqlite);
        }
        if (version <= 3) {
            apply_schema(db, postgres ? kMigrationV4Postgres : kMigrationV4Sqlite);
            apply_schema(db, kSchemaV4Additions);
            apply_schema(db, postgres ? kProfileTriggerPostgres : kProfileTriggerSqlite);
        }
        if (version < 5) {
            apply_schema(db, kMigrationV5);
        }
        if (version < 6) {
            apply_schema(db, kMigrationV6);
        }
        apply_schema(db, kMigrationV7);
        if (!postgres && db.query("PRAGMA foreign_key_check", {})->next()) {
            throw DatabaseError{};
        }
        db.exec("UPDATE lim_metadata SET version = $1 WHERE singleton = 1", {kSchemaVersion});
    }
    transaction.commit();
    if (!postgres) {
        db.script("PRAGMA foreign_keys=ON");
        auto keys = db.query("PRAGMA foreign_keys", {});
        if (!keys->next() || keys->integer(0) != 1) {
            throw DatabaseError{};
        }
    }
    return {};
}

std::expected<std::unique_ptr<Database>, StorageOpenError>
connect_store(const StorageOptions& options, bool create) {
    try {
        if (const auto* sqlite = std::get_if<SqliteOptions>(&options)) {
            const auto path = sqlite->file.u8string();
            if (path.empty() || path == u8":memory:" || path.find(u8'\0') != path.npos) {
                return std::unexpected(StorageOpenError::InvalidConfiguration);
            }
            return connect_sqlite(sqlite->file, create);
        }
        const auto& info = std::get<PostgresOptions>(options).connection_info;
        if (info.empty() || info.find('\0') != info.npos) {
            return std::unexpected(StorageOpenError::InvalidConfiguration);
        }
        return connect_postgres(info);
    } catch (const DatabaseError&) {
        return std::unexpected(StorageOpenError::ConnectionFailed);
    }
}

std::expected<void, StorageOpenError> apply_recovery(Database& db,
                                                     const StorageRecovery& recovery) {
    constexpr Sequence kSchemaBeforePasskeys = 6;
    Transaction transaction(db, TransactionMode::Write);
    auto metadata =
        db.query(db.is_postgres()
                     ? "SELECT version, generation FROM lim_metadata WHERE singleton=1 FOR UPDATE"
                     : "SELECT version, generation FROM lim_metadata WHERE singleton=1",
                 {});
    if (!metadata->next()) {
        return std::unexpected(StorageOpenError::UnsupportedSchema);
    }
    const auto version = metadata->integer(0);
    if (version != kSchemaBeforePasskeys && version != kSchemaVersion) {
        return std::unexpected(StorageOpenError::UnsupportedSchema);
    }
    if (decode_id(metadata->bytes(1)) != recovery.snapshot_generation) {
        return std::unexpected(StorageOpenError::GenerationMismatch);
    }
    metadata.reset();

    for (const auto& session : recovery.reviewed_devices) {
        auto device = db.query("SELECT account, revoked FROM lim_device WHERE id = $1",
                               {Bytes(session.device.bytes)});
        if (!device->next() || decode_id(device->bytes(0)) != session.account ||
            device->integer(1) != 0) {
            return std::unexpected(StorageOpenError::RecoveryDeviceMismatch);
        }
        if (db.query("SELECT 1 FROM lim_device WHERE credential = $1",
                     {Bytes(session.credential.bytes)})
                ->next()) {
            return std::unexpected(StorageOpenError::RecoveryCredentialReuse);
        }
    }
    db.exec("UPDATE lim_device SET revoked = 1 WHERE revoked = 0 AND id <> $1",
            {blob(kSystemDevice)});
    for (const auto& session : recovery.reviewed_devices) {
        db.exec("UPDATE lim_device SET credential = $2, revoked = 0 WHERE id = $1",
                {Bytes(session.device.bytes), Bytes(session.credential.bytes)});
    }
    mark_revoked_mls_rooms(db);
    db.exec(R"SQL(
        DELETE FROM lim_member
        WHERE device IN (SELECT id FROM lim_device WHERE revoked = 1)
          AND conversation IN (SELECT id FROM lim_conversation WHERE profile = 'host')
    )SQL");
    if (version == kSchemaBeforePasskeys) {
        apply_schema(db, kMigrationV7);
        db.exec("UPDATE lim_metadata SET version = $1 WHERE singleton = 1", {kSchemaVersion});
    }
    db.exec("DELETE FROM lim_login_ticket");
    db.exec("DELETE FROM lim_passkey_challenge");
    db.exec("UPDATE lim_auth_session SET revoked = 1");
    db.exec("UPDATE lim_metadata SET generation = $1 WHERE singleton = 1",
            {Bytes(recovery.new_generation.bytes)});
    transaction.commit();
    return {};
}

} // namespace
} // namespace storage_detail

using namespace storage_detail;

std::expected<std::unique_ptr<Store>, StorageOpenError> open_store(const StorageOptions& options,
                                                                   Id generation) {
    auto db = connect_store(options, true);
    if (!db) {
        return std::unexpected(db.error());
    }
    try {
        (*db)->configure();
        if (auto initialized = initialize(**db, generation); !initialized) {
            return std::unexpected(initialized.error());
        }
        return std::make_unique<SqlStore>(std::move(*db));
    } catch (const DatabaseError&) {
        return std::unexpected(StorageOpenError::InitializationFailed);
    }
}

std::expected<void, StorageOpenError> recover_store(const StorageOptions& options,
                                                    const StorageRecovery& recovery) {
    if (recovery.snapshot_generation == Id{} || recovery.new_generation == Id{} ||
        recovery.snapshot_generation == recovery.new_generation) {
        return std::unexpected(StorageOpenError::InvalidConfiguration);
    }
    const auto sessions = recovery.reviewed_devices;
    for (std::size_t i = 0; i < sessions.size(); ++i) {
        const auto& session = sessions[i];
        if (session.generation != recovery.new_generation || session.device == Id{} ||
            session.device == kSystemDevice || session.account == Id{} ||
            session.credential == Id{} ||
            std::ranges::any_of(sessions.first(i), [&](const Session& known) {
                return known.device == session.device || known.credential == session.credential;
            })) {
            return std::unexpected(StorageOpenError::InvalidConfiguration);
        }
    }
    auto db = connect_store(options, false);
    if (!db) {
        return std::unexpected(db.error());
    }
    try {
        (*db)->configure();
        return apply_recovery(**db, recovery);
    } catch (const DatabaseError&) {
        return std::unexpected(StorageOpenError::InitializationFailed);
    }
}

} // namespace lim
