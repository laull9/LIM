module;
#include <array>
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

module lim.storage:store_internal;
import lim.storage;
import :database;

namespace lim::storage_detail {

inline constexpr Sequence kSchemaVersion = 7;
inline constexpr Sequence kText = 0;
inline constexpr Sequence kJson = 1;
inline constexpr Sequence kBinary = 2;
inline constexpr Sequence kMls = 3;
inline constexpr std::size_t kMaxAccountConversations = 256;

inline constexpr Id make_id(std::array<unsigned char, 16> raw) {
    Id id{};
    for (std::size_t i = 0; i < raw.size(); ++i) {
        id.bytes[i] = static_cast<std::byte>(raw[i]);
    }
    return id;
}

inline constexpr Id kSystemAccount = make_id({0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x80,
                                              0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01});
inline constexpr Id kSystemDevice = make_id({0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x80,
                                             0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02});
inline constexpr Id kSystemCredential = make_id({0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00,
                                                 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03});

std::unexpected<Failure> fail(Error code, std::optional<Sequence> sequence = std::nullopt);
Bytes blob(const Id& id);
Bytes blob(const SecretDigest& digest);
std::string_view view(const std::string& text);
std::string text(Rows& rows, int column);
Id decode_id(Bytes bytes);
std::optional<Id> optional_id(Bytes bytes);
Sequence unix_now();

class Transaction {
  public:
    Transaction(Database& db, TransactionMode mode) : db_(db) { db_.begin(mode); }

    Transaction(const Transaction&) = delete;
    Transaction& operator=(const Transaction&) = delete;

    ~Transaction() {
        if (active_) {
            db_.rollback();
        }
    }

    void commit() {
        db_.script("COMMIT");
        active_ = false;
    }

  private:
    Database& db_;
    bool active_ = true;
};

struct Room {
    Sequence last_seq;
    Sequence retained_after;
    Sequence joined_after;
    std::string kind;
    std::optional<Id> group_instance_id;
    Sequence epoch;
    bool rekey_required;
    std::optional<Id> created_by;
};

class SqlStore final : public Store {
  public:
    explicit SqlStore(std::unique_ptr<Database> db) : db_(std::move(db)) {}

    Result<void> register_device(const Session& session) override;
    Result<void> revoke_device(Id device) override;
    Result<void> create_host_conversation(Id conversation) override;
    Result<void> set_member(Id conversation, Id device, bool active) override;
    Result<void> expire_through(Id conversation, Sequence through) override;
    Result<void> check_generation(Id generation) override;
    Result<void> check_session(const Session& session) override;
    Result<ConversationPage> list_conversations(const Session& session,
                                                std::optional<Id> after) override;
    Result<std::vector<Id>> authorized_conversations(const Session& session,
                                                     std::span<const Id> conversations) override;
    Result<ConversationSummary> conversation_summary(const Session& session,
                                                     Id conversation) override;
    Result<LoginMethods> login_methods(const Session& session) override;
    Result<void> set_login_email(const Session& session, std::string_view email) override;
    Result<std::string> issue_login_ticket(const LoginProof& source, SecretDigest digest, Sequence now) override;
    Result<AuthContext> login_with_ticket(SecretDigest digest, std::string_view issuer, Id new_account,
                                              std::string_view username, const DeviceLogin& grant) override;
    Result<void> issue_passkey_challenge(std::string_view challenge, std::string_view origin,
                                         std::optional<Id> new_account, Sequence now) override;
    Result<Id> passkey_registration_account(std::string_view challenge, std::string_view origin,
                                            Sequence now) override;
    Result<PasskeyRecord> find_passkey(std::string_view rp_id,
                                       std::span<const std::byte> credential_id) override;
    Result<AuthContext> register_passkey(std::string_view challenge, std::string_view origin,
                                         std::string_view rp_id,
                                         std::span<const std::byte> credential_id,
                                         const PasskeyRecord& passkey, std::string_view username,
                                         const DeviceLogin& grant) override;
    Result<AuthContext> login_with_passkey(std::string_view challenge, std::string_view origin,
                                           std::string_view rp_id,
                                           std::span<const std::byte> credential_id, Id account,
                                           Sequence counter, const DeviceLogin& grant) override;
    Result<void> link_github(const Session& session, SecretDigest digest, std::string_view issuer, Sequence now) override;
    Result<void> unlink_github(const Session& session) override;
    Result<ReadReceipt> mark_read(const Session& session, Id conversation,
                                  Sequence through) override;
    Result<StoredAccount> create_account(Id id, std::string_view username,
                                         std::string_view display_name,
                                         std::string_view password_hash) override;
    Result<StoredAccount> account_by_username(std::string_view username) override;
    Result<AuthContext> create_login(Id login, Id account, Id device, std::string_view device_name,
                                     Id credential, SecretDigest access_digest,
                                     SecretDigest refresh_digest, Sequence now,
                                     Sequence access_expires, Sequence refresh_expires) override;
    Result<AuthContext> rotate_login(SecretDigest old_refresh, SecretDigest access_digest,
                                     SecretDigest refresh_digest, Sequence now,
                                     Sequence access_expires, Sequence refresh_expires) override;
    Result<AuthContext> access_session(SecretDigest access_digest, Sequence now) override;
    Result<void> logout(Id login, Id account) override;
    Result<std::vector<AccountProfile>>
    search_accounts(const Session& session, std::string_view prefix, Sequence limit) override;
    Result<ConversationSummary> start_conversation(const Session& session, Id conversation,
                                                   std::span<const Id> targets,
                                                   std::string_view kind, std::string_view title,
                                                   std::string_view direct_key) override;
    Result<std::vector<DeviceSummary>> list_devices(const Session& session) override;
    Result<void> remove_device(const Session& session, Id device) override;
    Result<DefaultRooms> ensure_default_conversations(Id account, Id self_conversation,
                                                      Id system_conversation, Id system_event_key,
                                                      Id self_event_key,
                                                      std::string_view welcome_json,
                                                      std::string_view self_welcome_json) override;
    Result<void> append_system_notice(Id account, Id client_message_id,
                                      std::string_view json_payload) override;
    Result<std::vector<AccountProfile>> list_contacts(const Session& session) override;
    Result<AccountProfile> add_contact(const Session& session, Id target, Sequence now) override;
    Result<void> remove_contact(const Session& session, Id target) override;
    Result<std::vector<ContactEntry>> list_contact_entries(const Session& session) override;
    Result<ContactEntry> update_contact(const Session& session, Id target,
                                        std::optional<std::string_view> remark,
                                        std::optional<std::string_view> group_tag,
                                        std::optional<bool> starred, Sequence now) override;
    Result<ContactRequestOutcome> send_contact_request(const Session& session, Id request_id,
                                                       Id target, std::string_view note,
                                                       Sequence now) override;
    Result<ContactRequestList> list_contact_requests(const Session& session) override;
    Result<ContactRequestOutcome> respond_contact_request(const Session& session, Id request_id,
                                                          bool accept, Sequence now) override;
    Result<void> block_account(const Session& session, Id target, Sequence now) override;
    Result<void> unblock_account(const Session& session, Id target) override;
    Result<std::vector<AccountProfile>> list_blocks(const Session& session) override;
    Result<AccountPrefs> get_account_prefs(const Session& session) override;
    Result<AccountPrefs> set_account_prefs(const Session& session,
                                           std::optional<std::string_view> direct_policy,
                                           std::optional<std::string_view> call_policy,
                                           Sequence now) override;
    Result<CallPeer> can_call_conversation(const Session& session, Id conversation) override;
    Result<MediaMeta> put_media_single(const Session& session, Id conversation, Id media_id,
                                       std::string_view mime_type, std::string_view filename,
                                       std::span<const std::byte> data, Sequence now) override;
    Result<void> create_media_upload(const Session& session, Id conversation, Id media_id,
                                     std::string_view mime_type, std::string_view filename,
                                     Sequence now) override;
    Result<void> put_media_chunk(const Session& session, Id conversation, Id media_id,
                                 Sequence chunk_index, std::span<const std::byte> data) override;
    Result<MediaUploadProgress> media_upload_progress(const Session& session, Id conversation,
                                                     Id media_id) override;
    Result<MediaMeta> complete_media_upload(const Session& session, Id conversation, Id media_id,
                                            Sequence expected_chunks) override;
    Result<StoredMedia> get_media(const Session& session, Id conversation, Id media_id) override;
    Result<AuthContext> register_account_with_login(
        Id account, std::string_view username, std::string_view display_name,
        std::string_view password_hash, Id login, Id device, std::string_view device_name,
        Id credential, SecretDigest access_digest, SecretDigest refresh_digest, Sequence now,
        Sequence access_expires, Sequence refresh_expires, std::string_view email) override;
    Result<DefaultRooms> ensure_default_conversations(Id account, Id self_conversation,
                                                      Id system_conversation, Id system_event_key,
                                                      Id self_event_key,
                                                      std::string_view welcome_json,
                                                      std::string_view self_welcome_json,
                                                      const DefaultRoomNames& names) override;
    Result<MediaMeta> get_media_meta(const Session& session, Id conversation, Id media_id) override;
    Result<std::vector<std::byte>> read_media_range(const Session& session, Id conversation,
                                                    Id media_id, Sequence offset,
                                                    Sequence length) override;
    Result<void> cleanup_stale_media_uploads(Sequence older_than) override;
    Result<void> expire_before(Sequence cutoff_timestamp) override;
    Result<void> register_identity(const Session& session, std::span<const std::byte> identity_pub,
                                   std::span<const std::byte> signing_pub,
                                   std::span<const std::byte> cert_bytes, Sequence version,
                                   Sequence expires_at, Sequence now) override;
    Result<AccountIdentity> get_account_identity(const Session& session,
                                                 Id target_account) override;
    Result<KeyPackageCounts> upload_key_packages(const Session& session,
                                                 std::span<const KeyPackageUpload> packages,
                                                 Sequence now) override;
    Result<std::vector<ClaimedKeyPackage>> claim_key_packages(const Session& session,
                                                              std::span<const Id> target_accounts,
                                                              Sequence now) override;
    Result<ConversationSummary> create_mls_conversation(
        const Session& session, Id conversation, Id client_create_key, std::span<const Id> targets,
        std::string_view kind, std::string_view title, std::string_view direct_key,
        Id group_instance_id, std::span<const WelcomeUpload> welcomes, Sequence now) override;
    Result<MlsCommitReceipt>
    commit_mls_change(const Session& session, Id conversation, Id client_message_id,
                      Id group_instance_id, Sequence expected_epoch,
                      std::span<const std::byte> commit_payload, std::span<const Id> add_accounts,
                      std::span<const Id> remove_accounts, std::span<const Id> remove_devices,
                      std::span<const WelcomeUpload> welcomes, Sequence now) override;
    Result<std::vector<MlsWelcome>> get_mls_welcomes(const Session& session,
                                                     Id conversation) override;
    Result<Receipt> append(const Session& session, const Append& cmd) override;
    Result<Page> read(const Session& session, const Read& query) override;

  private:
    template <typename Operation>
    auto transact(TransactionMode mode, Operation&& operation, std::optional<Id> room = {}) {
        using Return = decltype(operation());
        try {
            Transaction transaction(*db_, mode);
            if (db_->is_postgres() && mode == TransactionMode::Write) {
                // Lock metadata before the room so revocation and recovery can take an
                // exclusive barrier without deadlocking against a conversation writer.
                if (room) {
                    db_->exec("SELECT singleton FROM lim_metadata WHERE singleton = 1 FOR SHARE");
                    db_->exec("SELECT id FROM lim_conversation WHERE id = $1 FOR UPDATE",
                              {blob(*room)});
                } else {
                    db_->exec("SELECT singleton FROM lim_metadata WHERE singleton = 1 FOR UPDATE");
                }
            }
            auto result = operation();
            if (result) {
                transaction.commit();
            }
            return result;
        } catch (const DatabaseError& error) {
            return Return(fail(error.busy ? Error::Overloaded : Error::TemporarilyUnavailable));
        }
    }

    template <typename Operation> auto write_room(Id conversation, Operation&& operation) {
        return transact(TransactionMode::Write, std::forward<Operation>(operation), conversation);
    }

    Result<void> revoke_device_access(Id device, std::optional<Id> account);
    Result<void> verify_generation(Id generation);
    Result<void> authenticate(const Session& session);
    Result<Room> authorized_room(const Session& session, Id conversation);
    std::vector<AccountProfile> conversation_members(Id conversation);
    Result<ConversationSummary> summary_for(const Session& session, Id conversation);
    Result<ConversationSummary> summary_for_start(const Session& session, Id conversation);
    Result<ContactEntry> contact_entry(Id owner, Id target);
    Result<ContactRequest> contact_request(Id request_id, Id actor);
    Result<ContactRequestOutcome> resolve_contact_request(ContactRequest request, Id actor,
                                                          bool accept, bool automatic,
                                                          Sequence now);
    AccountPrefs account_prefs(Id account);
    bool has_contact(Id owner, Id target);
    bool has_block(Id first, Id second);
    bool allows_direct(Id initiator, Id target);
    Result<Id> direct_peer(Id conversation, Id account);
    Result<void> check_account_capacity(Id account);
    Result<void> validate_member_account(Id account);
    void ensure_system_actor(const DefaultRoomNames& names);
    Result<void> replace_login_email(Id account, std::string_view email);
    Result<LoginProof> consume_login_ticket(SecretDigest digest, std::string_view issuer, Sequence now);
    Result<void> attach_github(Id account, const LoginProof& proof);
    Result<StoredAccount> insert_account(Id id, std::string_view username,
                                         std::string_view display_name,
                                         std::string_view password_hash, Sequence now);
    Result<AuthContext> insert_login(Id login, Id account, Id device, std::string_view device_name,
                                     Id credential, SecretDigest access_digest,
                                     SecretDigest refresh_digest, Sequence now,
                                     Sequence access_expires, Sequence refresh_expires);
    Result<MediaMeta> media_meta(Id conversation, Id media_id);
    Result<std::vector<std::byte>> media_range(const MediaMeta& meta, Sequence offset,
                                               Sequence length);
    Result<std::optional<Receipt>> replay_event(const Session& session, Id conversation,
                                                Id client_key, const Room& room, EventKind kind,
                                                std::optional<Sequence> format, Bytes payload,
                                                std::optional<MlsMessage> mls,
                                                Bytes commit_intent = {});
    Result<void> enroll_mls_device(Id conversation, Id device, Sequence epoch, Sequence join_seq,
                                   Bytes welcome, Sequence now);

    std::unique_ptr<Database> db_;
};

} // namespace lim::storage_detail
