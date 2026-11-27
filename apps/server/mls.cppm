module;
#include <algorithm>
#include <cstddef>
#include <memory>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>
#include <vector>

#include <LString.hpp>
#include <openssl/evp.h>

export module lim.server.mls;
import lim.server.auth;
import lim.server.binary;
import lim.server.config;
import lim.server.contract;
import lim.server.hub;
import lim.server.rate;
import lim.server.rpc;
import lim.storage;

export namespace lim::server {

enum class MlsRoute {
    RegisterIdentity,
    GetIdentity,
    Upload,
    Claim,
    Create,
    Commit,
    Welcome,
    Catalog
};

inline constexpr std::size_t kMlsRequestBytes = 2 * 1024 * 1024;

[[nodiscard]] WireReply handle_mls(Store& store, const Config& config, NotificationHub& hub,
                                   RateLimiter& rate, MlsRoute route, std::string_view token,
                                   Id generation, Id path_id, std::string_view body,
                                   std::string_view request_id);

} // namespace lim::server

namespace lim::server {
namespace {

struct InvalidInput {};
struct Rejected {
    Failure failure;
};

template <typename T> T checked(Result<T> result) {
    if (!result) {
        throw Rejected{result.error()};
    }
    if constexpr (!std::is_void_v<T>) {
        return std::move(*result);
    }
}

Json field(const Json& input, const char* name) {
    if (!input.is_object() || !input.contains(name)) {
        throw InvalidInput{};
    }
    return input[name];
}

std::string text(const Json& value) {
    if (!value.is_string()) {
        throw InvalidInput{};
    }
    return value.as_string();
}

Id nonzero_id(const Json& value) {
    const auto id = parse_id(text(value));
    if (!id || *id == Id{}) {
        throw InvalidInput{};
    }
    return *id;
}

Sequence integer(const Json& value, bool allow_string = false) {
    const auto num =
        allow_string && value.is_string() ? parse_sequence(value.as_string()) : json_integer(value);
    if (!num) {
        throw InvalidInput{};
    }
    return *num;
}

std::span<const std::byte> byte_view(std::string_view value) {
    return std::as_bytes(std::span(value.data(), value.size()));
}

std::string base64(std::span<const std::byte> value) {
    return LString::base64_encode(
        std::string_view(reinterpret_cast<const char*>(value.data()), value.size()));
}

std::string base64_bytes(std::string_view encoded, std::size_t limit = kMessageBytes) {
    if (encoded.empty() || encoded.size() % 4 != 0 || encoded.size() > 4 * ((limit + 2) / 3)) {
        throw InvalidInput{};
    }
    std::string bytes;
    try {
        bytes = LString::base64_decode(encoded);
    } catch (const std::invalid_argument&) {
        throw InvalidInput{};
    }
    if (bytes.empty() || bytes.size() > limit || base64(byte_view(bytes)) != encoded) {
        throw InvalidInput{};
    }
    return bytes;
}

std::vector<Id> ids(const Json& doc, const char* name, bool required = false) {
    if (!doc.contains(name) && !required) {
        return {};
    }
    const auto array = field(doc, name);
    if (!array.is_array() || array.json_size() > 1024 || (required && array.json_size() == 0)) {
        throw InvalidInput{};
    }
    std::vector<Id> result;
    result.reserve(array.json_size());
    for (std::size_t index = 0; index < array.json_size(); ++index) {
        result.push_back(nonzero_id(array[index]));
    }
    auto sorted = result;
    std::ranges::sort(sorted, {}, &Id::bytes);
    if (std::adjacent_find(sorted.begin(), sorted.end()) != sorted.end()) {
        throw InvalidInput{};
    }
    return result;
}

struct Welcomes {
    std::vector<std::string> bytes;
    std::vector<WelcomeUpload> uploads;
};

Welcomes welcomes(const Json& doc) {
    Welcomes result;
    if (!doc.contains("welcomes")) {
        return result;
    }
    const auto array = field(doc, "welcomes");
    if (!array.is_array() || array.json_size() > 1024) {
        throw InvalidInput{};
    }
    result.bytes.reserve(array.json_size());
    result.uploads.reserve(array.json_size());
    for (std::size_t index = 0; index < array.json_size(); ++index) {
        const auto item = array[index];
        result.bytes.push_back(base64_bytes(text(field(item, "welcome_base64")), kControlBytes));
        result.uploads.push_back(
            {nonzero_id(field(item, "device_id")), byte_view(result.bytes.back())});
    }
    return result;
}

WireReply json_reply(const Json& body) { return {200, body.dump()}; }

WireReply register_identity(Store& store, const Session& session, const Json& body) {
    const auto root = base64_bytes(text(field(body, "identity_pub_base64")));
    const auto signing_text = text(field(body, "signing_pub_base64"));
    const auto signing = base64_bytes(signing_text);
    const auto cert = base64_bytes(text(field(body, "cert_base64")));
    const auto version = integer(field(body, "version"));
    const auto expires = integer(field(body, "expires_at"));
    if (root.size() != 32 || signing.size() != 32 || cert.size() != 64 || version == 0) {
        throw InvalidInput{};
    }
    // This array is the canonical Ed25519 certificate transcript used by the clients.
    auto transcript = Json::array();
    transcript.push_back("lim.device-certificate.v1");
    transcript.push_back(encode_id(session.account));
    transcript.push_back(encode_id(session.device));
    transcript.push_back(signing_text);
    transcript.push_back(version);
    transcript.push_back(expires);
    const auto message = transcript.dump();
    const std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)> key(
        EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, nullptr,
                                    reinterpret_cast<const unsigned char*>(root.data()),
                                    root.size()),
        EVP_PKEY_free);
    const std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)> ctx(EVP_MD_CTX_new(),
                                                                      EVP_MD_CTX_free);
    if (!key || !ctx ||
        EVP_DigestVerifyInit(ctx.get(), nullptr, nullptr, nullptr, key.get()) != 1) {
        throw std::runtime_error("cannot initialize Ed25519 certificate verification");
    }
    if (EVP_DigestVerify(ctx.get(), reinterpret_cast<const unsigned char*>(cert.data()),
                         cert.size(), reinterpret_cast<const unsigned char*>(message.data()),
                         message.size()) != 1) {
        throw InvalidInput{};
    }
    checked(store.register_identity(session, byte_view(root), byte_view(signing), byte_view(cert),
                                    version, expires, current_time()));
    return {200, R"({"ok":true})"};
}

WireReply get_identity(Store& store, const Session& session, Id account) {
    const auto identity = checked(store.get_account_identity(session, account));
    auto devices = Json::array();
    for (const auto& device : identity.devices) {
        auto item = Json::object();
        item["device_id"] = encode_id(device.device);
        item["signing_pub_base64"] = base64(device.signing_pub);
        item["cert_base64"] = base64(device.cert_bytes);
        item["version"] = device.version;
        item["expires_at"] = device.expires_at;
        item["revoked"] = device.revoked;
        devices.push_back(std::move(item));
    }
    auto result = Json::object();
    result["account_id"] = encode_id(identity.account);
    result["identity_pub_base64"] = base64(identity.identity_pub);
    result["devices"] = std::move(devices);
    return json_reply(result);
}

WireReply upload_packages(Store& store, const Session& session, const Json& body) {
    const auto array = field(body, "packages");
    if (!array.is_array() || array.json_size() > 64) {
        throw InvalidInput{};
    }
    std::vector<std::string> bytes;
    std::vector<KeyPackageUpload> packages;
    bytes.reserve(array.json_size());
    packages.reserve(array.json_size());
    for (std::size_t index = 0; index < array.json_size(); ++index) {
        const auto item = array[index];
        bytes.push_back(base64_bytes(text(field(item, "package_base64"))));
        packages.push_back({nonzero_id(field(item, "id")), integer(field(item, "cipher_suite")),
                            byte_view(bytes.back()), integer(field(item, "expires_at"))});
    }
    const auto counts = checked(store.upload_key_packages(session, packages, current_time()));
    auto result = Json::object();
    result["uploaded"] = counts.uploaded;
    result["available"] = counts.available;
    return json_reply(result);
}

WireReply claim_packages(Store& store, const Session& session, const Json& body) {
    const auto targets = ids(body, "account_ids", true);
    const auto packages = checked(store.claim_key_packages(session, targets, current_time()));
    auto entries = Json::array();
    for (const auto& package : packages) {
        auto item = Json::object();
        item["id"] = encode_id(package.id);
        item["account_id"] = encode_id(package.account);
        item["device_id"] = encode_id(package.device);
        item["cipher_suite"] = package.cipher_suite;
        item["package_base64"] = base64(package.package_bytes);
        entries.push_back(std::move(item));
    }
    auto result = Json::object();
    result["packages"] = std::move(entries);
    return json_reply(result);
}

WireReply create_conversation(Store& store, const Session& session, const Json& body,
                              NotificationHub& hub) {
    const auto key = nonzero_id(field(body, "client_create_key"));
    const auto targets = ids(body, "account_ids", true);
    if (std::ranges::contains(targets, session.account)) {
        throw InvalidInput{};
    }
    const auto profile = body.contains("profile") ? text(body["profile"]) : "mls";
    const auto title = body.contains("title") ? text(body["title"]) : std::string{};
    const bool direct = targets.size() == 1;
    if (title.size() > 64 || title.find('\0') != title.npos || !LString::valid_utf8(title) ||
        (profile == "host" && !direct && title.empty())) {
        throw InvalidInput{};
    }
    const auto room = random_id();
    if (!room) {
        throw std::runtime_error("cannot create conversation identifier");
    }
    std::string direct_key;
    if (direct) {
        const auto self = encode_id(session.account);
        const auto other = encode_id(targets.front());
        const auto ordered = std::minmax(self, other);
        direct_key = ordered.first + ":" + ordered.second;
    }
    const auto kind = direct ? "direct" : "group";
    ConversationSummary summary;
    if (profile == "mls") {
        const auto group = nonzero_id(field(body, "group_instance_id"));
        const auto materials = welcomes(body);
        if (materials.uploads.empty()) {
            throw InvalidInput{};
        }
        if (direct) {
            direct_key.insert(0, "mls:");
        }
        summary = checked(store.create_mls_conversation(session, *room, key, targets, kind, title,
                                                        direct_key, group, materials.uploads,
                                                        current_time()));
    } else if (profile == "host" && !body.contains("group_instance_id") &&
               !body.contains("welcomes")) {
        if (!direct) {
            direct_key = "host-group:" + encode_id(session.account) + ":" + encode_id(key);
        }
        summary =
            checked(store.start_conversation(session, *room, targets, kind, title, direct_key));
    } else {
        throw InvalidInput{};
    }
    hub.catalog(summary);
    return json_reply(summary_json(summary));
}

WireReply commit(Store& store, const Session& session, Id room, const Json& body,
                 NotificationHub& hub) {
    const auto key = nonzero_id(field(body, "client_message_id"));
    const auto group = nonzero_id(field(body, "group_instance_id"));
    const auto epoch = integer(field(body, "expected_epoch"), true);
    const auto ciphertext = base64_bytes(text(field(body, "commit_base64")), kControlBytes);
    const auto add = ids(body, "add_account_ids");
    const auto remove = ids(body, "remove_account_ids");
    const auto devices = ids(body, "remove_device_ids");
    const auto materials = welcomes(body);
    const auto before = checked(store.conversation_summary(session, room));
    const auto receipt =
        checked(store.commit_mls_change(session, room, key, group, epoch, byte_view(ciphertext),
                                        add, remove, devices, materials.uploads, current_time()));
    if (!receipt.replayed) {
        hub.membership_changed(room, remove, devices);
        hub.hint(room, receipt.seq);
        hub.catalog(before);
        for (const auto& account : add) {
            hub.catalog(account);
        }
    }
    auto result = Json::object();
    result["seq"] = std::to_string(receipt.seq);
    result["epoch"] = std::to_string(epoch + 1);
    result["rekey_required"] = receipt.rekey_required;
    result["replayed"] = receipt.replayed;
    return json_reply(result);
}

WireReply get_welcomes(Store& store, const Session& session, Id conversation) {
    const auto rows = checked(store.get_mls_welcomes(session, conversation));
    auto entries = Json::array();
    for (const auto& welcome : rows) {
        auto item = Json::object();
        item["epoch"] = std::to_string(welcome.epoch);
        item["join_seq"] = std::to_string(welcome.join_seq);
        item["group_instance_id"] = encode_id(welcome.group_instance_id);
        item["welcome_base64"] = base64(welcome.welcome_bytes);
        entries.push_back(std::move(item));
    }
    auto result = Json::object();
    result["welcomes"] = std::move(entries);
    return json_reply(result);
}

WireReply catalog(Store& store, const Session& session) {
    auto entries = Json::array();
    std::optional<Id> cursor;
    do {
        const auto page = checked(store.list_conversations(session, cursor));
        for (const auto& summary : page.conversations) {
            entries.push_back(summary_json(summary));
        }
        cursor = page.next_after;
    } while (cursor);
    auto result = Json::object();
    result["conversations"] = std::move(entries);
    result["catalog_cursor"] = "0";
    return json_reply(result);
}

} // namespace

WireReply handle_mls(Store& store, const Config& config, NotificationHub& hub, RateLimiter& rate,
                     MlsRoute route, std::string_view token, Id generation, Id path_id,
                     std::string_view body, std::string_view request_id) {
    try {
        const auto principal = checked(authenticate_device(store, config, token, generation));
        const auto& session = *principal.session;
        switch (route) {
        case MlsRoute::GetIdentity:
            return get_identity(store, session, path_id);
        case MlsRoute::Welcome:
            return get_welcomes(store, session, path_id);
        case MlsRoute::Catalog:
            return catalog(store, session);
        default:
            break;
        }
        const auto admitted = route == MlsRoute::Claim ? rate.take_claim(session.account)
                                                       : rate.take(RateClass::Write);
        if (!admitted) {
            return wire_rate_limited(request_id);
        }
        const auto doc = parse_json(body);
        if (!doc || !doc->is_object()) {
            throw InvalidInput{};
        }
        switch (route) {
        case MlsRoute::RegisterIdentity:
            return register_identity(store, session, *doc);
        case MlsRoute::Upload:
            return upload_packages(store, session, *doc);
        case MlsRoute::Claim:
            return claim_packages(store, session, *doc);
        case MlsRoute::Create:
            return create_conversation(store, session, *doc, hub);
        case MlsRoute::Commit:
            return commit(store, session, path_id, *doc, hub);
        default:
            throw InvalidInput{};
        }
    } catch (const InvalidInput&) {
        return wire_error({Error::InvalidArgument, std::nullopt}, request_id);
    } catch (const Rejected& error) {
        return wire_error(error.failure, request_id);
    }
}

} // namespace lim::server
