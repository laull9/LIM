module;
#include <algorithm>
#include <cstddef>
#include <expected>
#include <initializer_list>
#include <memory>
#include <ranges>
#include <span>
#include <string>
#include <utility>
#include <variant>
#include <vector>

module lim.storage;
import :store_internal;
import :database;

namespace lim::storage_detail {
namespace {

constexpr Sequence kMaxKeyPackages = 64;

bool valid_public_bytes(Bytes bytes) { return !bytes.empty() && bytes.size() <= kMessageBytes; }

} // namespace

Result<void> SqlStore::register_identity(const Session& session, Bytes identity_pub,
                                         Bytes signing_pub, Bytes cert_bytes, Sequence version,
                                         Sequence expires_at, Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        if (const auto auth = authenticate(session); !auth) {
            return auth;
        }
        if (!valid_public_bytes(identity_pub) || !valid_public_bytes(signing_pub) ||
            !valid_public_bytes(cert_bytes) || version < 1 || now < 0 || expires_at <= now) {
            return fail(Error::InvalidArgument);
        }
        db_->exec(R"SQL(
            INSERT INTO lim_identity_key(account, identity_pub, updated_at) VALUES ($1, $2, $3)
            ON CONFLICT DO NOTHING
        )SQL",
                  {blob(session.account), identity_pub, now});
        auto root = db_->query("SELECT identity_pub FROM lim_identity_key WHERE account = $1",
                               {blob(session.account)});
        if (!root->next() || !std::ranges::equal(root->bytes(0), identity_pub)) {
            return fail(Error::IdempotencyConflict);
        }
        root.reset();
        auto cert = db_->query(R"SQL(
            SELECT signing_pub, cert_bytes, version, expires_at FROM lim_device_cert WHERE device = $1
        )SQL",
                               {blob(session.device)});
        if (cert->next()) {
            const auto saved_version = cert->integer(2);
            if (saved_version == version && std::ranges::equal(cert->bytes(0), signing_pub) &&
                std::ranges::equal(cert->bytes(1), cert_bytes) && cert->integer(3) == expires_at) {
                return {};
            }
            if (version <= saved_version) {
                return fail(Error::IdempotencyConflict);
            }
            cert.reset();
            db_->exec("UPDATE lim_key_package SET claimed = 1 WHERE device = $1 AND claimed = 0",
                      {blob(session.device)});
        }
        cert.reset();
        db_->exec(R"SQL(
            INSERT INTO lim_device_cert(device, account, signing_pub, cert_bytes, version,
                                        expires_at, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            ON CONFLICT (device) DO UPDATE SET signing_pub = EXCLUDED.signing_pub,
                cert_bytes = EXCLUDED.cert_bytes, version = EXCLUDED.version,
                expires_at = EXCLUDED.expires_at, created_at = EXCLUDED.created_at
        )SQL",
                  {blob(session.device), blob(session.account), signing_pub, cert_bytes, version,
                   expires_at, now});
        return {};
    });
}

Result<AccountIdentity> SqlStore::get_account_identity(const Session& session, Id target_account) {
    return transact(TransactionMode::Read, [&]() -> Result<AccountIdentity> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        auto root = db_->query("SELECT identity_pub FROM lim_identity_key WHERE account = $1",
                               {blob(target_account)});
        if (!root->next()) {
            return fail(Error::NotFoundOrForbidden);
        }
        const auto identity = root->bytes(0);
        AccountIdentity result{target_account, {identity.begin(), identity.end()}, {}};
        root.reset();
        auto rows = db_->query(R"SQL(
            SELECT c.device, c.signing_pub, c.cert_bytes, c.version, c.expires_at, c.created_at,
                   d.revoked
            FROM lim_device_cert c JOIN lim_device d ON d.id = c.device AND d.account = c.account
            WHERE c.account = $1 ORDER BY c.device
        )SQL",
                               {blob(target_account)});
        while (rows->next()) {
            const auto signing = rows->bytes(1);
            const auto cert = rows->bytes(2);
            result.devices.push_back({decode_id(rows->bytes(0)),
                                      {signing.begin(), signing.end()},
                                      {cert.begin(), cert.end()},
                                      rows->integer(3),
                                      rows->integer(4),
                                      rows->integer(5),
                                      rows->integer(6) != 0});
        }
        return result;
    });
}

Result<KeyPackageCounts> SqlStore::upload_key_packages(const Session& session,
                                                       std::span<const KeyPackageUpload> packages,
                                                       Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<KeyPackageCounts> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if (now < 0 || packages.size() > static_cast<std::size_t>(kMaxKeyPackages)) {
            return fail(Error::InvalidArgument);
        }
        if (!db_->query("SELECT 1 FROM lim_device_cert WHERE device = $1 AND expires_at > $2",
                        {blob(session.device), now})
                 ->next()) {
            return fail(Error::NotFoundOrForbidden);
        }
        auto count = db_->query(R"SQL(
            SELECT COUNT(*) FROM lim_key_package
            WHERE device = $1 AND claimed = 0 AND expires_at > $2
        )SQL",
                                {blob(session.device), now});
        if (!count->next()) {
            throw DatabaseError{};
        }
        KeyPackageCounts result{0, count->integer(0)};
        count.reset();
        for (const auto& package : packages) {
            if (package.id == Id{} || package.cipher_suite < 1 || package.cipher_suite > 65535 ||
                !valid_public_bytes(package.package_bytes) || package.expires_at <= now) {
                return fail(Error::InvalidArgument);
            }
            auto saved = db_->query(R"SQL(
                SELECT device, cipher_suite, package_bytes, expires_at FROM lim_key_package
                WHERE id = $1
            )SQL",
                                    {blob(package.id)});
            if (saved->next()) {
                if (decode_id(saved->bytes(0)) != session.device ||
                    saved->integer(1) != package.cipher_suite ||
                    !std::ranges::equal(saved->bytes(2), package.package_bytes) ||
                    saved->integer(3) != package.expires_at) {
                    return fail(Error::IdempotencyConflict);
                }
                continue;
            }
            saved.reset();
            if (result.available >= kMaxKeyPackages) {
                return fail(Error::Overloaded);
            }
            if (db_->query(R"SQL(
                SELECT 1 FROM lim_key_package WHERE device = $1 AND package_bytes = $2
            )SQL",
                           {blob(session.device), package.package_bytes})
                    ->next()) {
                return fail(Error::IdempotencyConflict);
            }
            db_->exec(R"SQL(
                INSERT INTO lim_key_package(id, account, device, cipher_suite, package_bytes,
                                            expires_at, created_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
            )SQL",
                      {blob(package.id), blob(session.account), blob(session.device),
                       package.cipher_suite, package.package_bytes, package.expires_at, now});
            ++result.uploaded;
            ++result.available;
        }
        return result;
    });
}

Result<std::vector<ClaimedKeyPackage>>
SqlStore::claim_key_packages(const Session& session, std::span<const Id> target_accounts,
                             Sequence now) {
    return transact(TransactionMode::Write, [&]() -> Result<std::vector<ClaimedKeyPackage>> {
        if (const auto auth = authenticate(session); !auth) {
            return std::unexpected(auth.error());
        }
        if (now < 0 || target_accounts.size() > kMaxKeyPackageClaimAccounts) {
            return fail(Error::InvalidArgument);
        }
        std::vector<ClaimedKeyPackage> claimed;
        std::vector<Id> seen;
        for (const auto account : target_accounts) {
            if (std::ranges::find(seen, account) != seen.end()) {
                continue;
            }
            if (account != session.account && !allows_direct(session.account, account)) {
                return fail(Error::NotFoundOrForbidden);
            }
            seen.push_back(account);
            auto rows = db_->query(R"SQL(
                WITH candidates AS (
                    SELECT p.id, ROW_NUMBER() OVER (
                        PARTITION BY p.device ORDER BY p.expires_at, p.id
                    ) AS priority
                    FROM lim_key_package p JOIN lim_device d ON d.id = p.device
                    JOIN lim_device_cert c ON c.device = p.device AND c.account = p.account
                    WHERE p.account = $1 AND d.account = $1 AND d.revoked = 0 AND c.expires_at > $2
                      AND p.expires_at > $2 AND p.claimed = 0
                )
                SELECT p.id, p.device, p.cipher_suite, p.package_bytes, p.expires_at
                FROM candidates x JOIN lim_key_package p ON p.id = x.id
                WHERE x.priority = 1 ORDER BY p.device
            )SQL",
                                   {blob(account), now});
            const auto first = claimed.size();
            while (rows->next()) {
                const auto package = rows->bytes(3);
                claimed.push_back({decode_id(rows->bytes(0)),
                                   account,
                                   decode_id(rows->bytes(1)),
                                   rows->integer(2),
                                   {package.begin(), package.end()},
                                   rows->integer(4)});
            }
            rows.reset();
            for (const auto& package : std::span(claimed).subspan(first)) {
                db_->exec("UPDATE lim_key_package SET claimed = 1 WHERE id = $1",
                          {blob(package.id)});
            }
        }
        return claimed;
    });
}

} // namespace lim::storage_detail
