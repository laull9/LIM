module;
#include <array>
#include <cstddef>
#include <expected>
#include <filesystem>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

export module lim.storage;
export import lim.chat;

export namespace lim {

struct SqliteOptions {
    std::filesystem::path file;
};

struct PostgresOptions {
    std::string connection_info;
};

using StorageOptions = std::variant<SqliteOptions, PostgresOptions>;
using SecretDigest = std::array<std::byte, 32>;

inline constexpr std::size_t kMediaMaxBytes = 20 * 1024 * 1024;
inline constexpr std::size_t kMediaChunkBytes = 384 * 1024;
inline constexpr std::size_t kMediaMaxChunkBytes = 512 * 1024;

struct MediaMeta {
    Id id;
    Id conversation;
    std::string mime_type;
    std::string filename;
    Sequence size_bytes;
    Sequence created_at;
};

struct StoredMedia {
    MediaMeta meta;
    std::vector<std::byte> content;
};

struct MediaUploadProgress {
    bool complete;
    std::vector<Sequence> received;
};

enum class StorageOpenError {
    InvalidConfiguration,
    ConnectionFailed,
    InitializationFailed,
    UnsupportedSchema,
    GenerationMismatch,
    RecoveryDeviceMismatch,
    RecoveryCredentialReuse
};

struct StorageRecovery {
    Id snapshot_generation;
    Id new_generation;
    std::span<const Session> reviewed_devices;
};

struct AccountProfile {
    Id id;
    std::string username;
    std::string display_name;
};

struct ContactEntry {
    Id account;
    std::string username;
    std::string display_name;
    std::string remark;
    std::string group_tag;
    bool starred = false;
    Sequence updated_at = 0;
};

struct ContactRequest {
    Id id;
    Id from_account;
    std::string from_username;
    std::string from_display_name;
    Id to_account;
    std::string to_username;
    std::string to_display_name;
    std::string note;
    std::string status;
    Sequence created_at = 0;
    Sequence updated_at = 0;
};

struct ContactRequestList {
    std::vector<ContactRequest> incoming;
    std::vector<ContactRequest> outgoing;
};

struct ContactRequestOutcome {
    ContactRequest request;
    bool auto_accepted = false;
    std::optional<ContactEntry> contact;
};

struct AccountPrefs {
    std::string direct_policy = "everyone";
    std::string call_policy = "contacts_only";
};

struct CallPeer {
    Id account;
    std::vector<Id> allowed_devices;
};

inline constexpr std::size_t kMaxConversationSubscriptions = 64;
inline constexpr std::size_t kMaxKeyPackageClaimAccounts = 8;

struct StoredAccount {
    Id id;
    std::string username;
    std::string display_name;
    std::string password_hash;
};

// Private login aliases use a single canonical spelling on both database backends.
[[nodiscard]] std::optional<std::string> normalized_email(std::string_view input);

struct LoginMethods {
    std::string email;
    std::string github_handle;
    bool has_password;
};

// Exactly one source supplies the proof: a password-verified account or a GitHub subject.
struct LoginProof {
    std::optional<Id> account;
    std::string issuer;
    Sequence subject = 0;
    std::string handle;
};

struct ReadReceipt {
    Sequence seq;
    bool advanced;
};

struct DeviceLogin {
    Id login;
    Id device;
    std::string device_name;
    Id credential;
    SecretDigest access;
    SecretDigest refresh;
    Sequence now;
    Sequence access_expires;
    Sequence refresh_expires;
};

struct AuthContext {
    Session session;
    Id login;
    std::string username;
    std::string display_name;
    Sequence access_expires;
    Sequence refresh_expires;
};

struct PasskeyRecord {
    Id account;
    Sequence algorithm;
    std::vector<std::byte> public_key;
    bool backup_eligible;
    Sequence counter;
};

struct DeviceSummary {
    Id id;
    std::string name;
    Sequence created_at;
    Sequence last_seen;
    bool revoked;
};

struct ConversationSummary {
    Id id;
    Sequence after;
    Sequence last_seq;
    std::string kind = "host";
    std::string title;
    std::vector<AccountProfile> members;
    bool account_scoped = false;
    std::string profile = "host";
    std::optional<Id> group_instance_id = std::nullopt;
    Sequence epoch = 0;
    bool rekey_required = false;
    Sequence read_seq = 0;
};

struct ConversationPage {
    std::vector<ConversationSummary> conversations;
    std::optional<Id> next_after;
};

struct DefaultRooms {
    ConversationSummary self_room;
    ConversationSummary system_room;
};

struct DefaultRoomNames {
    std::string_view self_title;
    std::string_view system_title;
    std::string_view system_account_name;
    std::string_view system_device_name;
};

struct DeviceCertificate {
    Id device;
    std::vector<std::byte> signing_pub;
    std::vector<std::byte> cert_bytes;
    Sequence version;
    Sequence expires_at;
    Sequence created_at;
    bool revoked;
};

struct AccountIdentity {
    Id account;
    std::vector<std::byte> identity_pub;
    std::vector<DeviceCertificate> devices;
};

struct KeyPackageUpload {
    Id id;
    Sequence cipher_suite;
    std::span<const std::byte> package_bytes;
    Sequence expires_at;
};

struct KeyPackageCounts {
    Sequence uploaded;
    Sequence available;
};

struct ClaimedKeyPackage {
    Id id;
    Id account;
    Id device;
    Sequence cipher_suite;
    std::vector<std::byte> package_bytes;
    Sequence expires_at;
};

struct MlsCommitReceipt {
    Sequence seq;
    bool replayed;
    bool rekey_required;
};

struct WelcomeUpload {
    Id device;
    std::span<const std::byte> welcome_bytes;
};

struct MlsWelcome {
    Sequence epoch;
    Sequence join_seq;
    Id group_instance_id;
    std::vector<std::byte> welcome_bytes;
};

// Host administration is trusted. Session.credential is an opaque credential ID
// supplied by an authenticated adapter. It is never an access token or password.
class Store : public Chat {
  public:
    [[nodiscard]] virtual Result<void> register_device(const Session& session) = 0;
    [[nodiscard]] virtual Result<void> revoke_device(Id device) = 0;
    [[nodiscard]] virtual Result<void> create_host_conversation(Id conversation) = 0;
    [[nodiscard]] virtual Result<void> set_member(Id conversation, Id device, bool active) = 0;
    [[nodiscard]] virtual Result<void> expire_through(Id conversation, Sequence through) = 0;
    [[nodiscard]] virtual Result<void> check_generation(Id generation) = 0;
    [[nodiscard]] virtual Result<void> check_session(const Session& session) = 0;
    [[nodiscard]] virtual Result<ConversationPage> list_conversations(const Session& session,
                                                                      std::optional<Id> after) = 0;
    [[nodiscard]] virtual Result<std::vector<Id>>
    authorized_conversations(const Session& session, std::span<const Id> conversations) = 0;
    [[nodiscard]] virtual Result<ConversationSummary> conversation_summary(const Session& session,
                                                                           Id conversation) = 0;

    [[nodiscard]] virtual Result<LoginMethods> login_methods(const Session& session) = 0;
    [[nodiscard]] virtual Result<void> set_login_email(const Session& session, std::string_view email) = 0;
    [[nodiscard]] virtual Result<std::string> issue_login_ticket(const LoginProof& source, SecretDigest digest, Sequence now) = 0;
    [[nodiscard]] virtual Result<AuthContext> login_with_ticket(SecretDigest digest, std::string_view issuer, Id new_account,
                                              std::string_view username, const DeviceLogin& grant) = 0;
    [[nodiscard]] virtual Result<void> issue_passkey_challenge(std::string_view challenge,
                                                               std::string_view origin,
                                                               std::optional<Id> new_account,
                                                               Sequence now) = 0;
    [[nodiscard]] virtual Result<Id> passkey_registration_account(std::string_view challenge,
                                                                  std::string_view origin,
                                                                  Sequence now) = 0;
    [[nodiscard]] virtual Result<PasskeyRecord>
    find_passkey(std::string_view rp_id, std::span<const std::byte> credential_id) = 0;
    [[nodiscard]] virtual Result<AuthContext>
    register_passkey(std::string_view challenge, std::string_view origin, std::string_view rp_id,
                     std::span<const std::byte> credential_id, const PasskeyRecord& passkey,
                     std::string_view username, const DeviceLogin& grant) = 0;
    [[nodiscard]] virtual Result<AuthContext>
    login_with_passkey(std::string_view challenge, std::string_view origin, std::string_view rp_id,
                       std::span<const std::byte> credential_id, Id account, Sequence counter,
                       const DeviceLogin& grant) = 0;
    [[nodiscard]] virtual Result<void> link_github(const Session& session, SecretDigest digest, std::string_view issuer, Sequence now) = 0;
    [[nodiscard]] virtual Result<void> unlink_github(const Session& session) = 0;
    [[nodiscard]] virtual Result<ReadReceipt> mark_read(const Session& session, Id conversation,
                                                        Sequence through) = 0;
    [[nodiscard]] virtual Result<StoredAccount> create_account(Id id, std::string_view username,
                                                               std::string_view display_name,
                                                               std::string_view password_hash) = 0;
    [[nodiscard]] virtual Result<StoredAccount> account_by_username(std::string_view username) = 0;
    [[nodiscard]] virtual Result<AuthContext>
    create_login(Id login, Id account, Id device, std::string_view device_name, Id credential,
                 SecretDigest access_digest, SecretDigest refresh_digest, Sequence now,
                 Sequence access_expires, Sequence refresh_expires) = 0;
    [[nodiscard]] virtual Result<AuthContext>
    rotate_login(SecretDigest old_refresh, SecretDigest access_digest, SecretDigest refresh_digest,
                 Sequence now, Sequence access_expires, Sequence refresh_expires) = 0;
    [[nodiscard]] virtual Result<AuthContext> access_session(SecretDigest access_digest,
                                                             Sequence now) = 0;
    [[nodiscard]] virtual Result<void> logout(Id login, Id account) = 0;
    [[nodiscard]] virtual Result<std::vector<AccountProfile>>
    search_accounts(const Session& session, std::string_view prefix, Sequence limit) = 0;
    [[nodiscard]] virtual Result<ConversationSummary>
    start_conversation(const Session& session, Id conversation, std::span<const Id> targets,
                       std::string_view kind, std::string_view title,
                       std::string_view direct_key) = 0;
    [[nodiscard]] virtual Result<std::vector<DeviceSummary>>
    list_devices(const Session& session) = 0;
    [[nodiscard]] virtual Result<void> remove_device(const Session& session, Id device) = 0;
    [[nodiscard]] virtual Result<DefaultRooms> ensure_default_conversations(
        Id account, Id self_conversation, Id system_conversation, Id system_event_key,
        Id self_event_key, std::string_view welcome_json, std::string_view self_welcome_json) = 0;
    [[nodiscard]] virtual Result<void> append_system_notice(Id account, Id client_message_id,
                                                            std::string_view json_payload) = 0;
    [[nodiscard]] virtual Result<std::vector<AccountProfile>>
    list_contacts(const Session& session) = 0;
    [[nodiscard]] virtual Result<AccountProfile> add_contact(const Session& session, Id target,
                                                             Sequence now) = 0;
    [[nodiscard]] virtual Result<void> remove_contact(const Session& session, Id target) = 0;
    [[nodiscard]] virtual Result<std::vector<ContactEntry>>
    list_contact_entries(const Session& session) = 0;
    [[nodiscard]] virtual Result<ContactEntry>
    update_contact(const Session& session, Id target, std::optional<std::string_view> remark,
                   std::optional<std::string_view> group_tag, std::optional<bool> starred,
                   Sequence now) = 0;
    [[nodiscard]] virtual Result<ContactRequestOutcome>
    send_contact_request(const Session& session, Id request_id, Id target, std::string_view note,
                         Sequence now) = 0;
    [[nodiscard]] virtual Result<ContactRequestList>
    list_contact_requests(const Session& session) = 0;
    [[nodiscard]] virtual Result<ContactRequestOutcome>
    respond_contact_request(const Session& session, Id request_id, bool accept, Sequence now) = 0;
    [[nodiscard]] virtual Result<void> block_account(const Session& session, Id target,
                                                     Sequence now) = 0;
    [[nodiscard]] virtual Result<void> unblock_account(const Session& session, Id target) = 0;
    [[nodiscard]] virtual Result<std::vector<AccountProfile>>
    list_blocks(const Session& session) = 0;
    [[nodiscard]] virtual Result<AccountPrefs> get_account_prefs(const Session& session) = 0;
    [[nodiscard]] virtual Result<AccountPrefs>
    set_account_prefs(const Session& session, std::optional<std::string_view> direct_policy,
                      std::optional<std::string_view> call_policy, Sequence now) = 0;
    [[nodiscard]] virtual Result<CallPeer> can_call_conversation(const Session& session,
                                                                 Id conversation) = 0;
    [[nodiscard]] virtual Result<MediaMeta>
    put_media_single(const Session& session, Id conversation, Id media_id,
                     std::string_view mime_type, std::string_view filename,
                     std::span<const std::byte> data, Sequence now) = 0;
    [[nodiscard]] virtual Result<void> create_media_upload(const Session& session, Id conversation,
                                                           Id media_id, std::string_view mime_type,
                                                           std::string_view filename,
                                                           Sequence now) = 0;
    [[nodiscard]] virtual Result<void> put_media_chunk(const Session& session, Id conversation,
                                                       Id media_id, Sequence chunk_index,
                                                       std::span<const std::byte> data) = 0;
    [[nodiscard]] virtual Result<MediaUploadProgress> media_upload_progress(
        const Session& session, Id conversation, Id media_id) = 0;
    [[nodiscard]] virtual Result<MediaMeta> complete_media_upload(const Session& session,
                                                                  Id conversation, Id media_id,
                                                                  Sequence expected_chunks) = 0;
    [[nodiscard]] virtual Result<StoredMedia> get_media(const Session& session, Id conversation,
                                                        Id media_id) = 0;

    [[nodiscard]] virtual Result<AuthContext> register_account_with_login(
        Id account, std::string_view username, std::string_view display_name,
        std::string_view password_hash, Id login, Id device, std::string_view device_name,
        Id credential, SecretDigest access_digest, SecretDigest refresh_digest, Sequence now,
        Sequence access_expires, Sequence refresh_expires, std::string_view email = {}) = 0;

    [[nodiscard]] virtual Result<DefaultRooms>
    ensure_default_conversations(Id account, Id self_conversation, Id system_conversation,
                                 Id system_event_key, Id self_event_key,
                                 std::string_view welcome_json, std::string_view self_welcome_json,
                                 const DefaultRoomNames& names) = 0;

    [[nodiscard]] virtual Result<MediaMeta> get_media_meta(const Session& session, Id conversation,
                                                           Id media_id) = 0;
    // The interval must lie within the completed media. A zero-length interval is allowed.
    [[nodiscard]] virtual Result<std::vector<std::byte>>
    read_media_range(const Session& session, Id conversation, Id media_id, Sequence offset,
                     Sequence length) = 0;
    [[nodiscard]] virtual Result<void> cleanup_stale_media_uploads(Sequence older_than) = 0;
    // Expires a contiguous prefix in each conversation. Timestamps use Unix seconds.
    [[nodiscard]] virtual Result<void> expire_before(Sequence cutoff_timestamp) = 0;

    // The adapter validates the certificate and the public MLS material before storage.
    [[nodiscard]] virtual Result<void>
    register_identity(const Session& session, std::span<const std::byte> identity_pub,
                      std::span<const std::byte> signing_pub, std::span<const std::byte> cert_bytes,
                      Sequence version, Sequence expires_at, Sequence now) = 0;
    [[nodiscard]] virtual Result<AccountIdentity> get_account_identity(const Session& session,
                                                                       Id target_account) = 0;
    [[nodiscard]] virtual Result<KeyPackageCounts>
    upload_key_packages(const Session& session, std::span<const KeyPackageUpload> packages,
                        Sequence now) = 0;
    [[nodiscard]] virtual Result<std::vector<ClaimedKeyPackage>>
    claim_key_packages(const Session& session, std::span<const Id> target_accounts,
                       Sequence now) = 0;

    [[nodiscard]] virtual Result<ConversationSummary> create_mls_conversation(
        const Session& session, Id conversation, Id client_create_key, std::span<const Id> targets,
        std::string_view kind, std::string_view title, std::string_view direct_key,
        Id group_instance_id, std::span<const WelcomeUpload> welcomes, Sequence now) = 0;
    [[nodiscard]] virtual Result<MlsCommitReceipt>
    commit_mls_change(const Session& session, Id conversation, Id client_message_id,
                      Id group_instance_id, Sequence expected_epoch,
                      std::span<const std::byte> commit_payload, std::span<const Id> add_accounts,
                      std::span<const Id> remove_accounts, std::span<const Id> remove_devices,
                      std::span<const WelcomeUpload> welcomes, Sequence now) = 0;
    [[nodiscard]] virtual Result<std::vector<MlsWelcome>> get_mls_welcomes(const Session& session,
                                                                           Id conversation) = 0;
};

// Opens a file or a dedicated PostgreSQL database. Initializes an empty store with
// the supplied generation; an existing store must match it. The owner serializes
// calls on a handle; separate handles coordinate through database transactions.
[[nodiscard]] std::expected<std::unique_ptr<Store>, StorageOpenError>
open_store(const StorageOptions& options, Id generation);

// Operates on an existing, restored database with all other LIM handles closed.
// Reviewed devices must be active in the snapshot and use fresh credential IDs.
// Their snapshot memberships are retained. All other devices lose access.
[[nodiscard]] std::expected<void, StorageOpenError> recover_store(const StorageOptions& options,
                                                                  const StorageRecovery& recovery);

} // namespace lim
