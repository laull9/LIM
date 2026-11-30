module;
#include <expected>
#include <initializer_list>
#include <limits>
#include <memory>
#include <optional>
#include <span>
#include <string_view>
#include <variant>
#include <vector>

module lim.storage;
import :database;
import :store_internal;

namespace lim::storage_detail {

Result<void> SqlStore::issue_passkey_challenge(std::string_view challenge, std::string_view origin,
                                               std::optional<Id> new_account, Sequence now) {
    constexpr Sequence kLifetime = 180;
    if (now < 0 || now > std::numeric_limits<Sequence>::max() - kLifetime) {
        return fail(Error::InvalidArgument);
    }
    return transact(TransactionMode::Write, [&]() -> Result<void> {
        db_->exec("DELETE FROM lim_passkey_challenge WHERE expires <= $1", {now});
        if (new_account) {
            db_->exec(R"SQL(
                INSERT INTO lim_passkey_challenge(challenge, origin, new_account, expires)
                VALUES ($1, $2, $3, $4)
            )SQL",
                      {challenge, origin, blob(*new_account), now + kLifetime});
        } else {
            db_->exec(R"SQL(
                INSERT INTO lim_passkey_challenge(challenge, origin, expires) VALUES ($1, $2, $3)
            )SQL",
                      {challenge, origin, now + kLifetime});
        }
        return {};
    });
}

Result<Id> SqlStore::passkey_registration_account(std::string_view challenge,
                                                  std::string_view origin, Sequence now) {
    return transact(TransactionMode::Read, [&]() -> Result<Id> {
        auto row = db_->query(R"SQL(
            SELECT new_account FROM lim_passkey_challenge
            WHERE challenge = $1 AND origin = $2 AND expires > $3 AND new_account IS NOT NULL
        )SQL",
                              {challenge, origin, now});
        if (!row->next()) {
            return fail(Error::LoginTicketExpired);
        }
        return decode_id(row->bytes(0));
    });
}

Result<PasskeyRecord> SqlStore::find_passkey(std::string_view rp_id, Bytes credential_id) {
    return transact(TransactionMode::Read, [&]() -> Result<PasskeyRecord> {
        auto row = db_->query(R"SQL(
            SELECT account, algorithm, public_key, backup_eligible, counter
            FROM lim_passkey WHERE rp_id = $1 AND credential_id = $2
        )SQL",
                              {rp_id, credential_id});
        if (!row->next()) {
            return fail(Error::Unauthenticated);
        }
        const auto key = row->bytes(2);
        return PasskeyRecord{decode_id(row->bytes(0)),
                             row->integer(1),
                             {key.begin(), key.end()},
                             row->integer(3) != 0,
                             row->integer(4)};
    });
}

Result<AuthContext> SqlStore::register_passkey(std::string_view challenge, std::string_view origin,
                                               std::string_view rp_id, Bytes credential_id,
                                               const PasskeyRecord& passkey,
                                               std::string_view username,
                                               const DeviceLogin& grant) {
    return transact(TransactionMode::Write, [&]() -> Result<AuthContext> {
        if (!db_->query(R"SQL(
            DELETE FROM lim_passkey_challenge
            WHERE challenge = $1 AND origin = $2 AND new_account = $3 AND expires > $4
            RETURNING challenge
        )SQL",
                        {challenge, origin, blob(passkey.account), grant.now})
                 ->next()) {
            return fail(Error::LoginTicketExpired);
        }
        if (auto inserted = insert_account(passkey.account, username, username, {}, grant.now);
            !inserted) {
            return std::unexpected(inserted.error());
        }
        if (!db_->query(R"SQL(
            INSERT INTO lim_passkey(rp_id, credential_id, account, algorithm, public_key,
                                    backup_eligible, counter)
            VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING account
        )SQL",
                        {rp_id, credential_id, blob(passkey.account), passkey.algorithm,
                         Bytes(passkey.public_key), Sequence(passkey.backup_eligible),
                         passkey.counter})
                 ->next()) {
            return fail(Error::IdentityInUse);
        }
        return insert_login(grant.login, passkey.account, grant.device, grant.device_name,
                            grant.credential, grant.access, grant.refresh, grant.now,
                            grant.access_expires, grant.refresh_expires);
    });
}

Result<AuthContext> SqlStore::login_with_passkey(std::string_view challenge,
                                                 std::string_view origin, std::string_view rp_id,
                                                 Bytes credential_id, Id account, Sequence counter,
                                                 const DeviceLogin& grant) {
    return transact(TransactionMode::Write, [&]() -> Result<AuthContext> {
        if (!db_->query(R"SQL(
            DELETE FROM lim_passkey_challenge
            WHERE challenge = $1 AND origin = $2 AND new_account IS NULL AND expires > $3
            RETURNING challenge
        )SQL",
                        {challenge, origin, grant.now})
                 ->next()) {
            return fail(Error::LoginTicketExpired);
        }
        // Synced credentials may have independent counters on different authenticators.
        if (!db_->query(R"SQL(
            UPDATE lim_passkey SET counter = CASE WHEN counter < $4 THEN $4 ELSE counter END
            WHERE rp_id = $1 AND credential_id = $2 AND account = $3
              AND (backup_eligible = 1 OR counter < $4 OR (counter = 0 AND $4 = 0))
            RETURNING account
        )SQL",
                        {rp_id, credential_id, blob(account), counter})
                 ->next()) {
            return fail(Error::Unauthenticated);
        }
        return insert_login(grant.login, account, grant.device, grant.device_name, grant.credential,
                            grant.access, grant.refresh, grant.now, grant.access_expires,
                            grant.refresh_expires);
    });
}

} // namespace lim::storage_detail
