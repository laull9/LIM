module;
#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <exception>
#include <map>
#include <optional>
#include <ranges>
#include <set>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include <LJson.hpp>
#include <LString.hpp>

export module lim.server.rpc;
import lim.server.auth;
import lim.server.config;
import lim.server.contract;
import lim.server.hub;
import lim.server.passkey;
import lim.server.rate;
import lim.storage;

export namespace lim::server {

inline constexpr std::size_t kRpcRequestBytes = 512 * 1024;

struct PasswordRequest {
    bool registration;
    bool proof_only;
    std::string email;
    std::string username;
    std::string display_name;
    std::string password;
    Id device;
    std::string device_name;
};

struct PasswordWork {
    PasswordRequest request;
    std::optional<std::string> hash;
    std::optional<Result<StoredAccount>> account;
    bool verified = false;
};

[[nodiscard]] std::optional<PasswordRequest> password_request(const Json& request);
void run_password_work(PasswordWork& work);
struct RpcReply {
    std::optional<std::string> body;
    bool limited = false;
};

[[nodiscard]] RateClass rpc_rate_class(const Json& request);
[[nodiscard]] RpcReply handle_rpc(Store& store, const Config& config, std::string_view token,
                                  const std::optional<Json>& request, NotificationHub& hub,
                                  RateLimiter& rate, const PasswordWork* password);
[[nodiscard]] std::string rpc_rate_error(const Json& request);
[[nodiscard]] Json summary_json(const ConversationSummary& summary);

} // namespace lim::server

namespace lim::server {
namespace {

constexpr std::size_t kBatchLimit = 16;
constexpr std::size_t kRpcResponseBytes = 2 * 1024 * 1024;
constexpr std::size_t kEnvelopeBytes = 1024;
constexpr std::size_t kEventMetadataBytes = 640;
constexpr std::size_t kMaxEncodedPayload = 4 * ((kMessageBytes + 2) / 3);
constexpr Sequence kAccessLifetime = 15 * 60;
constexpr Sequence kRefreshLifetime = 30 * 24 * 60 * 60;

static_assert((kRpcResponseBytes - kRpcRequestBytes) / kBatchLimit >
              kMaxEncodedPayload + kEnvelopeBytes * 2);

struct InvalidParams {};

Json field(const Json& params, const char* key) {
    if (!params.contains(key)) {
        throw InvalidParams{};
    }
    return params[key];
}

std::string text_field(const Json& params, const char* key) {
    const auto value = field(params, key);
    if (!value.is_string()) {
        throw InvalidParams{};
    }
    return value.as_string();
}

Id id_field(const Json& params, const char* key) {
    if (const auto id = parse_id(text_field(params, key)); id && *id != Id{}) {
        return *id;
    }
    throw InvalidParams{};
}

Sequence sequence_field(const Json& params, const char* key) {
    if (const auto result = parse_sequence(text_field(params, key))) {
        return *result;
    }
    throw InvalidParams{};
}

std::string encode_base64(std::span<const std::byte> bytes) {
    return LString::base64_encode(
        std::string_view(reinterpret_cast<const char*>(bytes.data()), bytes.size()));
}

std::span<const std::byte> byte_view(std::string_view text) {
    return std::as_bytes(std::span(text.data(), text.size()));
}

std::string decode_base64(std::string_view encoded, std::size_t limit = kMessageBytes) {
    if (encoded.empty() || encoded.size() > 4 * ((limit + 2) / 3) || encoded.size() % 4 != 0) {
        throw InvalidParams{};
    }
    std::string bytes;
    try {
        bytes = LString::base64_decode(encoded);
    } catch (const std::invalid_argument&) {
        throw InvalidParams{};
    }
    if (bytes.empty() || bytes.size() > limit || encode_base64(byte_view(bytes)) != encoded) {
        throw InvalidParams{};
    }
    return bytes;
}

std::string_view trim(std::string_view input) {
    while (!input.empty() && (input.front() == ' ' || input.front() == '\t')) {
        input.remove_prefix(1);
    }
    while (!input.empty() && (input.back() == ' ' || input.back() == '\t')) {
        input.remove_suffix(1);
    }
    return input;
}

std::string device_name_field(const Json& params) {
    const auto raw = text_field(params, "device_name");
    const auto value = trim(raw);
    if (value.empty() || value.size() > 64 || !LString::valid_utf8(value)) {
        throw InvalidParams{};
    }
    return std::string(value);
}

std::string search_prefix(std::string_view input) {
    const auto value = trim(input);
    if (value.empty() || value.size() > 48 || !LString::valid_utf8(value)) {
        throw InvalidParams{};
    }
    std::string result;
    result.reserve(value.size());
    for (const char raw : value) {
        const auto byte = static_cast<unsigned char>(raw);
        if (byte < 0x20 || byte == 0x7f) {
            throw InvalidParams{};
        }
        if (byte >= 'A' && byte <= 'Z') {
            result.push_back(static_cast<char>(byte + ('a' - 'A')));
        } else {
            result.push_back(raw);
        }
    }
    return result;
}

std::string make_system_payload(std::string_view title, std::string_view text) {
    auto doc = Json::object();
    doc["v"] = 1;
    doc["lim_msg"] = true;
    doc["kind"] = "system";
    if (!title.empty()) {
        doc["title"] = std::string(title);
    }
    doc["text"] = std::string(text);
    doc["ts"] = current_time() * 1000;
    return doc.dump();
}

Result<DefaultRooms> ensure_defaults(Store& store, Id account, std::string_view username,
                                     std::string_view display_name, std::string_view device_name) {
    const auto self_room = random_id();
    const auto system_room = random_id();
    const auto sys_key = random_id();
    if (!self_room || !system_room || !sys_key) {
        throw std::runtime_error("cannot create default conversation identifiers");
    }
    const std::string welcome_text =
        "欢迎来到 LIM，" + std::string(display_name) + "（@" + std::string(username) +
        "）！当前设备「" + std::string(device_name) +
        "」已登记。打开会话列表中的「加好友」或「创建群聊」即可开始。";
    const auto welcome_json = make_system_payload("欢迎使用 LIM", welcome_text);
    constexpr DefaultRoomNames names{"我的笔记", "系统消息", "LIM 系统通知", "LIM System"};
    return store.ensure_default_conversations(account, *self_room, *system_room, *sys_key,
                                              Id{}, welcome_json, {}, names);
}

struct TokenPair {
    std::string access;
    std::string refresh;
    SecretDigest access_digest;
    SecretDigest refresh_digest;
    Sequence now;
    Sequence access_expires;
    Sequence refresh_expires;
};

TokenPair make_tokens() {
    const auto access = random_token();
    const auto refresh = random_token();
    const auto access_digest = access ? secret_digest(*access) : std::nullopt;
    const auto refresh_digest = refresh ? secret_digest(*refresh) : std::nullopt;
    if (!access || !refresh || !access_digest || !refresh_digest) {
        throw std::runtime_error("cannot create authentication tokens");
    }
    const auto now = current_time();
    return TokenPair{*access,
                     *refresh,
                     *access_digest,
                     *refresh_digest,
                     now,
                     now + kAccessLifetime,
                     now + kRefreshLifetime};
}

Json auth_response(const AuthContext& context, const TokenPair& tokens) {
    auto result = Json::object();
    result["generation"] = encode_id(context.session.generation);
    result["account"] = encode_id(context.session.account);
    result["device"] = encode_id(context.session.device);
    result["username"] = context.username;
    result["display_name"] = context.display_name;
    result["access_token"] = tokens.access;
    result["refresh_token"] = tokens.refresh;
    result["access_expires_at"] = tokens.access_expires;
    result["refresh_expires_at"] = tokens.refresh_expires;
    return result;
}

struct RpcError {
    int code;
    std::string_view message;
    Json data = nullptr;
};

RpcError from_failure(const Failure& failure) {
    const auto detail = failure_info(failure.code);
    auto data = Json::object();
    data["name"] = std::string(detail.name);
    data["retryable"] = detail.retryable;
    if (failure.sequence) {
        data["sequence"] = std::to_string(*failure.sequence);
    }
    return {detail.rpc, detail.rpc == -32602 ? "Invalid params" : detail.name, std::move(data)};
}

template <typename T> void require(const Result<T>& result) {
    if (!result) {
        throw from_failure(result.error());
    }
}

Json accepted() {
    auto result = Json::object();
    result["ok"] = true;
    return result;
}

const Session& device_session(const Principal& principal, const Json& params) {
    if (!principal.session) {
        throw RpcError{-32001, "Device authentication required"};
    }
    auto& session = *principal.session;
    const auto supplied = id_field(params, "generation");
    if (supplied != session.generation) {
        throw from_failure(Failure{Error::RecoveryRequired, std::nullopt});
    }
    return session;
}

void require_operator(const Principal& principal) {
    if (!principal.is_operator) {
        throw RpcError{-32003, "Operator authorization required"};
    }
}

Json profile_json(const AccountProfile& profile) {
    auto result = Json::object();
    result["account"] = encode_id(profile.id);
    result["username"] = profile.username;
    result["display_name"] = profile.display_name;
    return result;
}

} // namespace

Json summary_json(const ConversationSummary& summary) {
    auto result = Json::object();
    result["conversation_id"] = encode_id(summary.id);
    result["after"] = std::to_string(summary.after);
    result["last_seq"] = std::to_string(summary.last_seq);
    result["read_seq"] = std::to_string(summary.read_seq);
    result["profile"] = summary.profile;
    if (summary.group_instance_id) {
        result["group_instance_id"] = encode_id(*summary.group_instance_id);
        result["epoch"] = std::to_string(summary.epoch);
        result["rekey_required"] = summary.rekey_required;
    }
    if (summary.account_scoped) {
        result["kind"] = summary.kind;
        result["title"] = summary.title;
        Json members = Json::array();
        for (const auto& member : summary.members) {
            members.push_back(profile_json(member));
        }
        result["members"] = std::move(members);
    }
    return result;
}

namespace {

std::string rpc_method(const Json& request) {
    if (request.is_object() && request.contains("jsonrpc") && request["jsonrpc"] == "2.0" &&
        request.contains("method") && request["method"].is_string()) {
        return request["method"].as_string();
    }
    return {};
}

bool is_password_method(std::string_view method) {
    return method == "account.register" || method == "account.login" || method == "account.password.prove";
}

RpcError rate_error() {
    auto data = Json::object();
    data["name"] = "rate_limited";
    data["retryable"] = true;
    return {-32029, "rate_limited", std::move(data)};
}

} // namespace

RateClass rpc_rate_class(const Json& request) {
    const auto method = rpc_method(request);
    if (is_password_method(method) || method == "account.refresh" ||
        method == "account.ticket.login" || method == "account.passkey.begin" ||
        method == "account.passkey.finish") {
        return RateClass::Auth;
    }
    if (method == "message.send" || method == "conversation.start" ||
        method == "conversation.create" || method == "conversation.set_member" ||
        method == "conversation.expire" || method == "device.revoke" || method == "device.remove" ||
        method == "account.logout" || method == "account.email.set" || method == "account.github.link" ||
        method == "account.github.unlink" || method == "conversation.read" || method == "contact.add" || method == "contact.remove" ||
        method == "contact.update" || method == "contact.request.send" ||
        method == "contact.request.respond" || method == "contact.block" ||
        method == "contact.unblock" || method == "account.prefs.set") {
        return RateClass::Write;
    }
    return RateClass::None;
}

std::optional<PasswordRequest> password_request(const Json& request) {
    const auto method = rpc_method(request);
    if (!is_password_method(method) || !request.contains("params") ||
        !request["params"].is_object()) {
        return std::nullopt;
    }
    if (request.contains("id") && !request["id"].is_null() && !request["id"].is_number() &&
        !request["id"].is_string()) {
        return std::nullopt;
    }
    try {
        const auto params = request["params"];
        const bool registration = method == "account.register";
        const bool proof_only = method == "account.password.prove";
        const auto identifier = text_field(params, "username");
        const auto username = !registration && identifier.contains('@') ? normalized_email(identifier)
                                                                        : normalized_username(identifier);
        auto password = text_field(params, "password");
        if (!username || password.size() < 8 || password.size() > 128) {
            return std::nullopt;
        }
        std::string email;
        std::string display;
        if (registration) {
            if (params.contains("email")) {
                const auto normalized = normalized_email(text_field(params, "email"));
                if (!normalized) {
                    return std::nullopt;
                }
                email = *normalized;
            }
            display = trim(text_field(params, "display_name"));
            if (!valid_display_name(display)) {
                return std::nullopt;
            }
        }
        return PasswordRequest{registration, proof_only, std::move(email),
                               *username,
                               std::move(display),
                               std::move(password),
                               proof_only ? Id{} : id_field(params, "device_id"),
                               proof_only ? std::string{} : device_name_field(params)};
    } catch (const InvalidParams&) {
        return std::nullopt;
    }
}

void run_password_work(PasswordWork& work) {
    if (work.request.registration) {
        work.hash = hash_password(work.request.password);
        return;
    }
    constexpr std::string_view dummy =
        "scrypt$32768$8$1$506184905836f98fef926057c74728bb$"
        "db869344f0c70f4371d2c5767ec0cb226aba09cc6971c2e940232c575c9b3763";
    const std::string_view hash =
        work.account && *work.account ? std::string_view((*work.account)->password_hash) : dummy;
    work.verified = verify_password(work.request.password, hash);
}

namespace {

Json finish_login(Store& store, const AuthContext& context, const TokenPair& tokens,
                  std::string_view device_name, bool notify, NotificationHub& hub) {
    const auto defaults = ensure_defaults(store, context.session.account, context.username, context.display_name,
                                          std::string(device_name));
    require(defaults);
    if (notify) {
        if (const auto notice_key = random_id()) {
            const auto notice = make_system_payload(
                "安全提醒", "设备「" + std::string(device_name) + "」（" +
                                encode_id(context.session.device).substr(0, 8) + "…）已登录你的账号。");
            if (store.append_system_notice(context.session.account, *notice_key, notice)) {
                const auto room =
                    store.conversation_summary(context.session, defaults->system_room.id);
                if (room) {
                    hub.hint(room->id, room->last_seq);
                }
            }
        }
    }
    hub.catalog(context.session.account);
    return auth_response(context, tokens);
}

std::string passkey_username(Id account) {
    auto id = encode_id(account);
    std::erase(id, '-');
    return "lim_" + id.substr(0, 20);
}

Json begin_passkey(Store& store, const PasskeyConfig& config, bool registration) {
    const auto challenge = random_token();
    const auto account = registration ? random_id() : std::nullopt;
    if (!challenge || (registration && !account)) {
        throw std::runtime_error("cannot create passkey challenge");
    }
    require(store.issue_passkey_challenge(*challenge, config.origin, account, current_time()));
    auto result = Json::object();
    result["challenge"] = *challenge;
    result["rp_id"] = config.rp_id;
    if (account) {
        result["user_id_base64"] = encode_base64(account->bytes);
        result["username"] = passkey_username(*account);
    }
    return result;
}

Json finish_passkey(Store& store, const PasskeyConfig& config, bool registration,
                    const Json& params, NotificationHub& hub) {
    const auto client_data = decode_base64(text_field(params, "client_data_base64"), 4096);
    const auto authenticator_data =
        decode_base64(text_field(params, "authenticator_data_base64"), 4096);
    const auto credential_id = decode_base64(text_field(params, "credential_id_base64"), 1023);
    const auto device = id_field(params, "device_id");
    const auto device_name = device_name_field(params);
    const auto challenge = passkey_challenge(config, client_data, registration);
    if (!challenge) {
        throw from_failure(Failure{Error::Unauthenticated, std::nullopt});
    }
    const auto login = random_id();
    const auto credential = random_id();
    if (!login || !credential) {
        throw std::runtime_error("cannot create login identifiers");
    }
    const auto tokens = make_tokens();
    const DeviceLogin grant{*login,
                            device,
                            device_name,
                            *credential,
                            tokens.access_digest,
                            tokens.refresh_digest,
                            tokens.now,
                            tokens.access_expires,
                            tokens.refresh_expires};
    const auto id = byte_view(credential_id);
    if (registration) {
        const auto algorithm = field(params, "algorithm");
        if (!algorithm.is_number() || (algorithm != -7 && algorithm != -257)) {
            throw InvalidParams{};
        }
        const auto account =
            store.passkey_registration_account(*challenge, config.origin, grant.now);
        require(account);
        const auto passkey = read_passkey_registration(
            config, *account, algorithm == -7 ? -7 : -257, credential_id, authenticator_data);
        if (!passkey) {
            throw from_failure(Failure{Error::Unauthenticated, std::nullopt});
        }
        const auto context = store.register_passkey(*challenge, config.origin, config.rp_id, id,
                                                    *passkey, passkey_username(*account), grant);
        require(context);
        return finish_login(store, *context, tokens, device_name, false, hub);
    }
    const auto handle = decode_base64(text_field(params, "user_id_base64"), Id{}.bytes.size());
    const auto signature = decode_base64(text_field(params, "signature_base64"), 512);
    const auto passkey = store.find_passkey(config.rp_id, id);
    require(passkey);
    if (!std::ranges::equal(byte_view(handle), passkey->account.bytes)) {
        throw from_failure(Failure{Error::Unauthenticated, std::nullopt});
    }
    const auto counter =
        verify_passkey_assertion(config, *passkey, authenticator_data, client_data, signature);
    if (!counter) {
        throw from_failure(Failure{Error::Unauthenticated, std::nullopt});
    }
    const auto context = store.login_with_passkey(*challenge, config.origin, config.rp_id, id,
                                                  passkey->account, *counter, grant);
    require(context);
    return finish_login(store, *context, tokens, device_name, true, hub);
}

Json proof_response(Store& store, const LoginProof& proof) {
    const auto token = random_token();
    const auto digest = token ? secret_digest(*token) : std::nullopt;
    if (!digest) {
        throw std::runtime_error("cannot create login proof");
    }
    const auto username = store.issue_login_ticket(proof, *digest, current_time());
    require(username);
    auto result = Json::object();
    result["ticket"] = *token;
    result["username"] = *username;
    result["handle"] = proof.handle;
    return result;
}

Json finish_password(Store& store, const PasswordWork* work, NotificationHub& hub) {
    if (!work) {
        throw InvalidParams{};
    }
    const auto& request = work->request;
    if (request.registration && !work->hash) {
        throw std::runtime_error("cannot hash account password");
    }
    if (!request.registration && (!work->account || !*work->account || !work->verified)) {
        if (work->account && !*work->account &&
            (*work->account).error().code != Error::NotFoundOrForbidden) {
            throw from_failure((*work->account).error());
        }
        throw from_failure(Failure{Error::Unauthenticated, std::nullopt});
    }
    if (request.proof_only) {
        return proof_response(store, LoginProof{(*work->account)->id, {}, 0, {}});
    }
    const auto account = request.registration ? random_id() : std::optional((*work->account)->id);
    const auto credential = random_id();
    const auto login = random_id();
    if (!account || !credential || !login) {
        throw std::runtime_error("cannot create login identifiers");
    }
    const auto tokens = make_tokens();
    const auto context =
        request.registration
            ? store.register_account_with_login(
                  *account, request.username, request.display_name, *work->hash, *login,
                  request.device, request.device_name, *credential, tokens.access_digest,
                  tokens.refresh_digest, tokens.now, tokens.access_expires, tokens.refresh_expires, request.email)
            : store.create_login(*login, *account, request.device, request.device_name, *credential,
                                 tokens.access_digest, tokens.refresh_digest, tokens.now,
                                 tokens.access_expires, tokens.refresh_expires);
    require(context);
    return finish_login(store, *context, tokens, request.device_name, !request.registration, hub);
}

Json refresh_account(Store& store, const Json& params) {
    const auto old_refresh = secret_digest(text_field(params, "refresh_token"));
    if (!old_refresh) {
        throw InvalidParams{};
    }
    const auto tokens = make_tokens();
    const auto context =
        store.rotate_login(*old_refresh, tokens.access_digest, tokens.refresh_digest, tokens.now,
                           tokens.access_expires, tokens.refresh_expires);
    require(context);
    return auth_response(*context, tokens);
}

Json logout_account(Store& store, const Principal& principal, NotificationHub& hub) {
    if (!principal.account_session || !principal.login || !principal.session) {
        throw RpcError{-32001, "Device authentication required"};
    }
    require(store.logout(*principal.login, principal.session->account));
    hub.close_login(*principal.login);
    return accepted();
}

Json search_accounts(Store& store, const Principal& principal, const Json& params) {
    const auto& session = device_session(principal, params);
    const auto prefix = search_prefix(text_field(params, "query"));
    const auto accounts = store.search_accounts(session, prefix, 20);
    require(accounts);
    Json users = Json::array();
    for (const auto& account : *accounts) {
        users.push_back(profile_json(account));
    }
    auto result = Json::object();
    result["users"] = std::move(users);
    return result;
}

Json start_conversation(Store& store, const Principal& principal, const Json& params,
                        NotificationHub& hub) {
    const auto& session = device_session(principal, params);
    const auto requested = field(params, "account_ids");
    if (!requested.is_array() || requested.json_size() == 0 || requested.json_size() > 8) {
        throw InvalidParams{};
    }
    if (requested.json_size() == 1 && requested[0].is_string()) {
        const auto single = parse_id(requested[0].as_string());
        if (single && *single == session.account) {
            const auto defaults = ensure_defaults(
                store, session.account, principal.username,
                principal.display_name.empty() ? principal.username : principal.display_name,
                "当前设备");
            require(defaults);
            hub.catalog(defaults->self_room);
            return summary_json(defaults->self_room);
        }
    }
    std::vector<Id> targets;
    for (std::size_t index = 0; index < requested.json_size(); ++index) {
        const auto value = requested[index];
        if (!value.is_string()) {
            throw InvalidParams{};
        }
        const auto id = parse_id(value.as_string());
        if (!id || *id == Id{} || *id == session.account ||
            std::ranges::find(targets, *id) != targets.end()) {
            throw InvalidParams{};
        }
        targets.push_back(*id);
    }
    std::string title;
    if (params.contains("title")) {
        title = std::string(trim(text_field(params, "title")));
        if (title.empty() || title.size() > 64 || !LString::valid_utf8(title)) {
            throw InvalidParams{};
        }
    }
    const auto direct = targets.size() == 1;
    if (!direct && title.empty()) {
        throw InvalidParams{};
    }
    const auto conversation = random_id();
    if (!conversation) {
        throw std::runtime_error("cannot create conversation identifier");
    }
    std::string direct_key;
    if (direct) {
        const auto self_key = encode_id(session.account);
        const auto target_key = encode_id(targets.front());
        const auto ordered = std::minmax(self_key, target_key);
        direct_key = ordered.first + ":" + ordered.second;
    }
    const auto summary = store.start_conversation(session, *conversation, targets,
                                                  direct ? "direct" : "group", title, direct_key);
    require(summary);
    hub.catalog(*summary);
    return summary_json(*summary);
}

Json contact_json(const ContactEntry& contact) {
    auto result = profile_json({contact.account, contact.username, contact.display_name});
    result["remark"] = contact.remark;
    result["group_tag"] = contact.group_tag;
    result["starred"] = contact.starred;
    result["updated_at"] = contact.updated_at;
    return result;
}

Json request_json(const ContactRequest& request) {
    auto result = Json::object();
    result["request_id"] = encode_id(request.id);
    result["from_account"] = encode_id(request.from_account);
    result["from_username"] = request.from_username;
    result["from_display_name"] = request.from_display_name;
    result["to_account"] = encode_id(request.to_account);
    result["to_username"] = request.to_username;
    result["to_display_name"] = request.to_display_name;
    result["note"] = request.note;
    result["status"] = request.status;
    result["created_at"] = request.created_at;
    result["updated_at"] = request.updated_at;
    return result;
}

Json outcome_json(const ContactRequestOutcome& outcome) {
    auto result = Json::object();
    result["request"] = request_json(outcome.request);
    if (outcome.contact) {
        result["contact"] = contact_json(*outcome.contact);
    }
    return result;
}

std::optional<std::string> optional_contact_text(const Json& params, const char* key,
                                                 std::size_t limit) {
    if (!params.contains(key)) {
        return std::nullopt;
    }
    auto value = text_field(params, key);
    if (value.size() > limit || value.find('\0') != value.npos || !LString::valid_utf8(value)) {
        throw InvalidParams{};
    }
    return value;
}

Json list_contacts(Store& store, const Session& session) {
    const auto contacts = store.list_contact_entries(session);
    require(contacts);
    auto entries = Json::array();
    for (const auto& contact : *contacts) {
        entries.push_back(contact_json(contact));
    }
    auto result = Json::object();
    result["contacts"] = std::move(entries);
    return result;
}

Json update_contact(Store& store, const Session& session, const Json& params) {
    const auto remark = optional_contact_text(params, "remark", 48);
    const auto group = optional_contact_text(params, "group_tag", 32);
    std::optional<bool> starred;
    if (params.contains("starred")) {
        const auto value = params["starred"];
        if (!value.is_boolean()) {
            throw InvalidParams{};
        }
        starred = value.as_bool();
    }
    const auto updated = store.update_contact(session, id_field(params, "account_id"), remark,
                                              group, starred, current_time());
    require(updated);
    auto result = Json::object();
    result["contact"] = contact_json(*updated);
    return result;
}

Json send_contact_request(Store& store, const Session& session, const Json& params,
                          NotificationHub& hub) {
    const auto target = id_field(params, "account_id");
    const auto note = optional_contact_text(params, "note", 160);
    const auto id = random_id();
    if (!id) {
        throw std::runtime_error("cannot create contact request identifier");
    }
    const auto outcome =
        store.send_contact_request(session, *id, target, note.value_or(""), current_time());
    require(outcome);
    hub.catalog(target);
    if (outcome->auto_accepted) {
        hub.catalog(session.account);
    }
    auto result = outcome_json(*outcome);
    result["auto_accepted"] = outcome->auto_accepted;
    return result;
}

Json list_contact_requests(Store& store, const Session& session) {
    const auto requests = store.list_contact_requests(session);
    require(requests);
    auto incoming = Json::array();
    auto outgoing = Json::array();
    for (const auto& request : requests->incoming) {
        incoming.push_back(request_json(request));
    }
    for (const auto& request : requests->outgoing) {
        outgoing.push_back(request_json(request));
    }
    auto result = Json::object();
    result["incoming"] = std::move(incoming);
    result["outgoing"] = std::move(outgoing);
    return result;
}

Json respond_contact_request(Store& store, const Session& session, const Json& params,
                             NotificationHub& hub) {
    const auto action = text_field(params, "action");
    if (action != "accept" && action != "reject") {
        throw InvalidParams{};
    }
    const auto outcome = store.respond_contact_request(session, id_field(params, "request_id"),
                                                       action == "accept", current_time());
    require(outcome);
    hub.catalog(outcome->request.from_account);
    hub.catalog(outcome->request.to_account);
    return outcome_json(*outcome);
}

Json set_block(Store& store, const Session& session, const Json& params, bool block,
               NotificationHub& hub) {
    const auto target = id_field(params, "account_id");
    if (block) {
        require(store.block_account(session, target, current_time()));
        hub.cancel_calls_between(session.account, target);
        hub.catalog(target);
    } else {
        require(store.unblock_account(session, target));
    }
    hub.catalog(session.account);
    return accepted();
}

Json list_blocks(Store& store, const Session& session) {
    const auto blocks = store.list_blocks(session);
    require(blocks);
    auto entries = Json::array();
    for (const auto& profile : *blocks) {
        entries.push_back(profile_json(profile));
    }
    auto result = Json::object();
    result["blocks"] = std::move(entries);
    return result;
}

Json account_prefs(Store& store, const Session& session, const Json& params, bool update) {
    const auto prefs = update
                           ? store.set_account_prefs(
                                 session, optional_contact_text(params, "direct_policy", 13),
                                 optional_contact_text(params, "call_policy", 13), current_time())
                           : store.get_account_prefs(session);
    require(prefs);
    auto result = Json::object();
    result["direct_policy"] = prefs->direct_policy;
    result["call_policy"] = prefs->call_policy;
    return result;
}

Json add_contact(Store& store, const Principal& principal, const Json& params) {
    const auto& session = device_session(principal, params);
    const auto target = id_field(params, "account_id");
    const auto contact = store.add_contact(session, target, current_time());
    require(contact);
    auto result = Json::object();
    result["contact"] = profile_json(*contact);
    return result;
}

Json remove_contact(Store& store, const Principal& principal, const Json& params) {
    const auto& session = device_session(principal, params);
    const auto target = id_field(params, "account_id");
    require(store.remove_contact(session, target));
    return accepted();
}

Json list_account_devices(Store& store, const Principal& principal, const Json& params) {
    const auto& session = device_session(principal, params);
    const auto devices = store.list_devices(session);
    require(devices);
    Json entries = Json::array();
    for (const auto& device : *devices) {
        auto entry = Json::object();
        entry["device_id"] = encode_id(device.id);
        entry["name"] = device.name;
        entry["created_at"] = device.created_at;
        entry["last_seen"] = device.last_seen;
        entry["revoked"] = device.revoked;
        entries.push_back(std::move(entry));
    }
    auto result = Json::object();
    result["devices"] = std::move(entries);
    return result;
}

using CatalogState = std::map<Id, std::map<Id, bool, IdLess>, IdLess>;

CatalogState online_catalog(Store& store, NotificationHub& hub) {
    CatalogState state;
    for (const auto& session : hub.online_sessions()) {
        auto& rooms = state[session.account];
        std::optional<Id> cursor;
        do {
            const auto page = store.list_conversations(session, cursor);
            if (!page) {
                break;
            }
            for (const auto& room : page->conversations) {
                rooms[room.id] = room.rekey_required;
            }
            cursor = page->next_after;
        } while (cursor);
    }
    return state;
}

void notify_revocation(Store& store, NotificationHub& hub, Id device, const CatalogState& before) {
    hub.device_changed(device);
    hub.close_device(device);
    for (const auto& [account, rooms] : online_catalog(store, hub)) {
        const auto previous = before.find(account);
        if (previous == before.end() || previous->second != rooms) {
            hub.catalog(account);
        }
    }
}

Json remove_account_device(Store& store, const Principal& principal, const Json& params,
                           NotificationHub& hub) {
    const auto& session = device_session(principal, params);
    const auto target_device = id_field(params, "device_id");
    const auto before = online_catalog(store, hub);
    require(store.remove_device(session, target_device));
    notify_revocation(store, hub, target_device, before);
    hub.catalog(session.account);
    if (const auto notice_key = random_id()) {
        const auto notice =
            make_system_payload("设备已撤销", "设备 " + encode_id(target_device).substr(0, 8) +
                                                  "… 已被撤销，无法继续访问会话。");
        if (store.append_system_notice(session.account, *notice_key, notice)) {
            std::optional<Id> cursor;
            do {
                const auto page = store.list_conversations(session, cursor);
                if (!page) {
                    break;
                }
                const auto system =
                    std::ranges::find(page->conversations, "system", &ConversationSummary::kind);
                if (system != page->conversations.end()) {
                    hub.hint(system->id, system->last_seq);
                    break;
                }
                cursor = page->next_after;
            } while (cursor);
        }
    }
    return accepted();
}

Json send_message(Store& store, const Principal& principal, const Json& params,
                  NotificationHub& hub) {
    const auto& session = device_session(principal, params);
    const auto conversation = id_field(params, "conversation_id");
    const auto key = id_field(params, "client_message_id");
    const auto type = text_field(params, "content_type");
    std::string payload;
    HostContent format = HostContent::Text;
    if (type == "application/octet-stream" && !params.contains("text")) {
        format = HostContent::Binary;
        payload = decode_base64(text_field(params, "payload_base64"));
    } else if ((type == "text/plain" || type == "application/json") &&
               !params.contains("payload_base64")) {
        payload = text_field(params, "text");
        if (type == "text/plain" && !LString::valid_utf8(payload)) {
            throw InvalidParams{};
        }
        if (type == "application/json") {
            format = HostContent::Json;
            if (payload.size() <= kMessageBytes && !parse_json(payload)) {
                throw InvalidParams{};
            }
        }
    } else {
        throw InvalidParams{};
    }
    const auto result = store.append(session, {conversation, key, format, byte_view(payload)});
    require(result);
    if (!result->replayed) {
        hub.hint(conversation, result->seq);
    }
    auto reply = Json::object();
    reply["seq"] = std::to_string(result->seq);
    reply["replayed"] = result->replayed;
    return reply;
}

Json read_events(Store& store, const Principal& principal, const Json& params, std::size_t budget) {
    const auto& session = device_session(principal, params);
    const auto conversation = id_field(params, "conversation_id");
    const auto after = sequence_field(params, "after");
    const auto up_to =
        params.contains("up_to") ? std::optional(sequence_field(params, "up_to")) : std::nullopt;
    const auto page = store.read(session, {conversation, after, up_to});
    require(page);
    Json events = Json::array();
    Sequence next = after;
    for (const auto& event : page->events) {
        const auto bytes = 4 * ((event.payload.size() + 2) / 3) + kEventMetadataBytes;
        if (bytes > budget) {
            if (events.json_size() == 0) {
                throw from_failure(Failure{Error::PayloadTooLarge, std::nullopt});
            }
            break;
        }
        budget -= bytes;
        auto item = Json::object();
        item["seq"] = std::to_string(event.seq);
        item["device_id"] = encode_id(event.sender_device);
        item["account_id"] = encode_id(event.sender_account);
        item["username"] = event.username;
        item["display_name"] = event.display_name;
        item["client_message_id"] = encode_id(event.client_message_id);
        item["type"] = event.kind == EventKind::MlsCommit ? "event.mls_commit" : "event.message";
        item["profile"] = "host";
        item["created_at"] = event.created_at;
        if (const auto* mls = std::get_if<MlsMessage>(&event.format)) {
            item["profile"] = "mls";
            item["group_instance_id"] = encode_id(mls->group_instance);
            item["epoch"] = std::to_string(mls->epoch);
        }
        const auto type = content_type(event.format);
        if (type.empty()) {
            throw RpcError{-32603, "Internal error"};
        }
        item["content_type"] = std::string(type);
        item["payload_base64"] = encode_base64(event.payload);
        events.push_back(std::move(item));
        next = event.seq;
    }
    auto result = Json::object();
    result["up_to"] = std::to_string(page->up_to);
    result["next_after"] = std::to_string(next);
    result["events"] = std::move(events);
    return result;
}

Json list_conversations(Store& store, const Principal& principal, const Json& params) {
    const auto& session = device_session(principal, params);
    const auto cursor =
        params.contains("after") ? std::optional(id_field(params, "after")) : std::nullopt;
    const auto page = store.list_conversations(session, cursor);
    require(page);
    Json entries = Json::array();
    for (const auto& item : page->conversations) {
        entries.push_back(summary_json(item));
    }
    auto result = Json::object();
    result["conversations"] = std::move(entries);
    result["next_after"] = nullptr;
    if (page->next_after) {
        result["next_after"] = encode_id(*page->next_after);
    }
    return result;
}

Json dispatch(Store& store, const Config& config, const Principal& principal,
              std::string_view method, const Json& params, std::size_t budget, NotificationHub& hub,
              const PasswordWork* password) {
    if (!params.is_object()) {
        throw InvalidParams{};
    }
    if (is_password_method(method)) {
        return finish_password(store, password, hub);
    }
    if (method == "auth.providers") {
        auto settings = Json::object();
        settings["email"] = true;
        if (config.passkey) {
            settings["passkey_origin"] = config.passkey->origin;
        }
        if (config.github) {
            auto github = Json::object();
            github["authorize_url"] = config.github->origin + "/login/oauth/authorize";
            github["client_id"] = config.github->client_id;
            github["redirect_uri"] = config.github->redirect_uri;
            settings["github"] = std::move(github);
        }
        return settings;
    }
    if ((method == "account.passkey.begin" || method == "account.passkey.finish") &&
        config.passkey) {
        const auto operation = text_field(params, "operation");
        if (operation != "register" && operation != "login") {
            throw InvalidParams{};
        }
        const bool registration = operation == "register";
        return method == "account.passkey.begin"
                   ? begin_passkey(store, *config.passkey, registration)
                   : finish_passkey(store, *config.passkey, registration, params, hub);
    }
    if (method == "account.ticket.login") {
        const auto digest = secret_digest(text_field(params, "ticket"));
        const auto username = params.contains("username")
                                  ? normalized_username(text_field(params, "username"))
                                  : std::optional<std::string>("");
        if (!digest || !username) {
            throw InvalidParams{};
        }
        const auto account = random_id();
        const auto login = random_id();
        const auto credential = random_id();
        if (!account || !login || !credential) {
            throw std::runtime_error("cannot create login identifiers");
        }
        const auto tokens = make_tokens();
        const DeviceLogin grant{
            *login,      id_field(params, "device_id"), device_name_field(params),
            *credential, tokens.access_digest,          tokens.refresh_digest,
            tokens.now,  tokens.access_expires,         tokens.refresh_expires};
        const auto auth = store.login_with_ticket(
            *digest, config.github ? config.github->origin : "", *account, *username, grant);
        require(auth);
        return finish_login(store, *auth, tokens, grant.device_name,
                            auth->session.account != *account, hub);
    }
    if (method == "account.logins" || method == "account.email.set" ||
        method == "account.github.link" || method == "account.github.unlink") {
        const auto& session = device_session(principal, params);
        if (!principal.account_session) {
            throw from_failure({Error::NotFoundOrForbidden, {}});
        }
        if (method == "account.email.set") {
            const auto raw = text_field(params, "email");
            const auto email = raw.empty() ? std::optional<std::string>("") : normalized_email(raw);
            if (!email) {
                throw InvalidParams{};
            }
            require(store.set_login_email(session, *email));
        } else if (method == "account.github.link") {
            const auto digest = secret_digest(text_field(params, "ticket"));
            if (!config.github || !digest) {
                throw InvalidParams{};
            }
            require(store.link_github(session, *digest, config.github->origin, current_time()));
        } else if (method == "account.github.unlink") {
            require(store.unlink_github(session));
        }
        const auto methods = store.login_methods(session);
        require(methods);
        auto result = Json::object();
        result["email"] = methods->email;
        result["github_handle"] = methods->github_handle;
        result["has_password"] = methods->has_password;
        return result;
    }
    if (method == "conversation.read") {
        const auto& session = device_session(principal, params);
        const auto through = sequence_field(params, "through");
        const auto position =
            store.mark_read(session, id_field(params, "conversation_id"), through);
        require(position);
        if (position->advanced) {
            hub.read_progress(session.account, session.device);
        }
        auto result = Json::object();
        result["read_seq"] = std::to_string(position->seq);
        return result;
    }
    if (method == "account.refresh") {
        return refresh_account(store, params);
    }
    if (method == "account.logout") {
        return logout_account(store, principal, hub);
    }
    if (method == "session.info") {
        if (!principal.session) {
            throw RpcError{-32001, "Device authentication required"};
        }
        const auto& session = *principal.session;
        require(store.check_session(session));
        auto result = Json::object();
        result["generation"] = encode_id(session.generation);
        result["account"] = encode_id(session.account);
        result["device"] = encode_id(session.device);
        if (principal.account_session) {
            result["username"] = principal.username;
            result["display_name"] = principal.display_name;
        }
        return result;
    }
    if (method == "account.search") {
        return search_accounts(store, principal, params);
    }
    if (method == "contact.list") {
        return list_contacts(store, device_session(principal, params));
    }
    if (method == "contact.update") {
        return update_contact(store, device_session(principal, params), params);
    }
    if (method == "contact.request.send") {
        return send_contact_request(store, device_session(principal, params), params, hub);
    }
    if (method == "contact.request.list") {
        return list_contact_requests(store, device_session(principal, params));
    }
    if (method == "contact.request.respond") {
        return respond_contact_request(store, device_session(principal, params), params, hub);
    }
    if (method == "contact.block" || method == "contact.unblock") {
        return set_block(store, device_session(principal, params), params,
                         method == "contact.block", hub);
    }
    if (method == "contact.blocks") {
        return list_blocks(store, device_session(principal, params));
    }
    if (method == "account.prefs.get" || method == "account.prefs.set") {
        return account_prefs(store, device_session(principal, params), params,
                             method == "account.prefs.set");
    }
    if (method == "contact.add") {
        return add_contact(store, principal, params);
    }
    if (method == "contact.remove") {
        return remove_contact(store, principal, params);
    }
    if (method == "conversation.start") {
        return start_conversation(store, principal, params, hub);
    }
    if (method == "device.list") {
        return list_account_devices(store, principal, params);
    }
    if (method == "device.remove") {
        return remove_account_device(store, principal, params, hub);
    }
    if (method == "conversation.list") {
        return list_conversations(store, principal, params);
    }
    if (method == "message.send") {
        return send_message(store, principal, params, hub);
    }
    if (method == "conversation.events") {
        return read_events(store, principal, params, budget);
    }
    if (method != "conversation.create" && method != "conversation.set_member" &&
        method != "conversation.expire" && method != "device.revoke") {
        throw RpcError{-32601, "Method not found"};
    }
    require_operator(principal);
    if (id_field(params, "generation") != config.generation) {
        throw from_failure(Failure{Error::RecoveryRequired, std::nullopt});
    }
    if (method == "device.revoke") {
        const auto device = id_field(params, "device_id");
        const auto before = online_catalog(store, hub);
        require(store.revoke_device(device));
        notify_revocation(store, hub, device, before);
        return accepted();
    }
    const auto conversation = id_field(params, "conversation_id");
    if (method == "conversation.create") {
        if (text_field(params, "profile") != "host") {
            throw from_failure(Failure{Error::ProfileMismatch, std::nullopt});
        }
        require(store.create_host_conversation(conversation));
    } else if (method == "conversation.set_member") {
        const auto& active = field(params, "active");
        if (!active.is_boolean()) {
            throw InvalidParams{};
        }
        const auto device = id_field(params, "device_id");
        require(store.set_member(conversation, device, active.as_bool()));
        hub.membership_changed(conversation, {},
                               active.as_bool() ? std::span<const Id>{} : std::span(&device, 1));
        hub.device_changed(device);
    } else {
        require(store.expire_through(conversation, sequence_field(params, "through")));
        hub.membership_changed(conversation);
    }
    return accepted();
}

Json envelope(const Json& id) {
    auto result = Json::object();
    result["jsonrpc"] = "2.0";
    result["id"] = id;
    return result;
}

Json error_response(const Json& id, const RpcError& error) {
    auto detail = Json::object();
    detail["code"] = error.code;
    detail["message"] = std::string(error.message);
    if (!error.data.is_null()) {
        detail["data"] = error.data;
    }
    auto result = envelope(id);
    result["error"] = std::move(detail);
    return result;
}

Json handle_request(Store& store, const Config& config, const Principal& principal,
                    const Json& request, std::size_t budget, NotificationHub& hub,
                    RateLimiter& rate, bool batch, const PasswordWork* password, bool& limited) {
    if (!request.is_object()) {
        return error_response(nullptr, {-32600, "Invalid Request"});
    }
    const bool notification = !request.contains("id");
    const Json id = notification ? Json(nullptr) : request["id"];
    const bool valid_id = id.is_null() || id.is_number() || id.is_string();
    const bool valid_version = request.contains("jsonrpc") && request["jsonrpc"] == "2.0";
    const auto method = request.contains("method") ? request["method"] : Json(nullptr);
    if (!valid_id || !valid_version || !method.is_string()) {
        return error_response(valid_id ? id : Json(nullptr), {-32600, "Invalid Request"});
    }

    const auto name = method.as_string();
    if (batch && is_password_method(name)) {
        return error_response(id, {-32600, "Invalid Request"});
    }
    const auto invoke = [&]() -> Json {
        const auto category = rpc_rate_class(request);
        const bool meter =
            (category == RateClass::Auth && batch) ||
            (category == RateClass::Write && (principal.session || principal.is_operator));
        if (meter && !rate.take(category)) {
            limited = true;
            throw rate_error();
        }
        return dispatch(store, config, principal, name,
                        request.contains("params") ? request["params"] : Json::object(), budget,
                        hub, password);
    };
    try {
        auto result = invoke();
        if (!notification) {
            auto response = envelope(id);
            response["result"] = std::move(result);
            return response;
        }
    } catch (const InvalidParams&) {
        if (!notification) {
            return error_response(id, {-32602, "Invalid params"});
        }
    } catch (const RpcError& error) {
        if (!notification) {
            return error_response(id, error);
        }
    } catch (const std::exception&) {
        if (!notification) {
            return error_response(id, {-32603, "Internal error"});
        }
    }
    return nullptr;
}

} // namespace

std::string rpc_rate_error(const Json& request) {
    return error_response(request.contains("id") ? request["id"] : Json(nullptr), rate_error())
        .dump();
}

RpcReply handle_rpc(Store& store, const Config& config, std::string_view token,
                    const std::optional<Json>& request, NotificationHub& hub, RateLimiter& rate,
                    const PasswordWork* password) {
    if (!request) {
        return {error_response(nullptr, {-32700, "Parse error"}).dump()};
    }
    const auto principal = authenticate(store, config, token);
    bool limited = false;
    if (!request->is_array()) {
        const auto response = handle_request(store, config, principal, *request,
                                             kRpcResponseBytes - kRpcRequestBytes - kEnvelopeBytes,
                                             hub, rate, false, password, limited);
        return {response.is_null() ? std::nullopt : std::optional(response.dump()), limited};
    }
    if (request->json_size() == 0) {
        return {error_response(nullptr, {-32600, "Invalid Request"}).dump()};
    }
    if (request->json_size() > kBatchLimit) {
        return {error_response(nullptr, {-32013, "Batch limit exceeded"}).dump()};
    }
    const auto budget =
        (kRpcResponseBytes - kRpcRequestBytes) / request->json_size() - kEnvelopeBytes;
    Json responses = Json::array();
    const auto& batch = *request;
    for (std::size_t index = 0; index < batch.json_size(); ++index) {
        auto response = handle_request(store, config, principal, batch[index], budget, hub, rate,
                                       true, nullptr, limited);
        if (!response.is_null()) {
            responses.push_back(std::move(response));
        }
    }
    return {responses.json_size() == 0 ? std::nullopt : std::optional(responses.dump())};
}

} // namespace lim::server
