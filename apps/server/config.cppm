module;
#include <algorithm>
#include <array>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <limits>
#include <memory>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <unordered_set>
#include <utility>
#include <vector>

#include <LJson.hpp>
#include <openssl/crypto.h>
#include <openssl/evp.h>

export module lim.server.config;
import lim.server.auth;
import lim.storage;

export namespace lim::server {

using Json = LJson::Json;
using Digest = std::array<unsigned char, 32>;

struct Device {
    Session session;
    Digest token_digest;
};

struct RateLimits {
    unsigned int auth = 16;
    unsigned int writes = 512;
    unsigned int claims = 32;
};

struct RtcConfig {
    std::vector<std::string> stun_urls;
    std::vector<std::string> turn_urls;
    std::string turn_shared_secret;
    Sequence turn_ttl_seconds = 600;
};

struct GithubConfig {
    std::string origin;
    std::string client_id;
    std::string client_secret;
    std::string redirect_uri;
};

struct PasskeyConfig {
    std::string origin;
    std::string rp_id;
};

struct Config {
    StorageOptions storage;
    Id generation;
    std::uint16_t port = 7400;
    Digest operator_digest;
    std::vector<Device> devices;
    std::vector<std::string> allowed_origins;
    RateLimits rate_limit;
    RtcConfig rtc;
    std::optional<GithubConfig> github;
    std::optional<PasskeyConfig> passkey;
};

struct Principal {
    std::optional<Session> session;
    bool is_operator = false;
    std::optional<Id> login;
    std::string username;
    std::string display_name;
    bool account_session = false;
    std::optional<Sequence> access_expires;
};

[[nodiscard]] std::optional<Json> parse_json(std::string_view input);
[[nodiscard]] std::optional<Sequence> json_integer(const Json& value);
[[nodiscard]] std::optional<Id> parse_id(std::string_view input);
[[nodiscard]] std::string encode_id(Id id);
[[nodiscard]] Config load_config(const std::filesystem::path& path);
[[nodiscard]] Result<Principal> authenticate_device(Store& store, const Config& config,
                                                    std::string_view token, Id generation);
[[nodiscard]] Principal authenticate(const Config& config, std::string_view token);
[[nodiscard]] Principal authenticate(Store& store, const Config& config, std::string_view token);

} // namespace lim::server

namespace lim::server {
namespace {

constexpr std::size_t kConfigBytes = 128 * 1024;
constexpr std::size_t kDeviceLimit = 256;
constexpr std::size_t kJsonDepth = 32;
constexpr std::string_view kHex = "0123456789abcdef";

std::optional<unsigned char> hex_byte(char first, char second) {
    const auto high = kHex.find(first);
    const auto low = kHex.find(second);
    if (high == kHex.npos || low == kHex.npos) {
        return std::nullopt;
    }
    return static_cast<unsigned char>((high << 4) | low);
}

std::optional<Digest> parse_digest(std::string_view input) {
    Digest digest{};
    if (input.size() != digest.size() * 2) {
        return std::nullopt;
    }
    for (std::size_t i = 0; i < digest.size(); ++i) {
        const auto byte = hex_byte(input[i * 2], input[i * 2 + 1]);
        if (!byte) {
            return std::nullopt;
        }
        digest[i] = *byte;
    }
    return digest;
}

std::string string_field(const Json& object, const char* key) {
    if (!object.is_object() || !object.contains(key)) {
        throw std::runtime_error(std::string("missing config field ") + key);
    }
    const auto value = object[key];
    if (!value.is_string()) {
        throw std::runtime_error(std::string("expected string in ") + key);
    }
    return value.as_string();
}

Id id_field(const Json& object, const char* key) {
    if (const auto id = parse_id(string_field(object, key)); id && *id != Id{}) {
        return *id;
    }
    throw std::runtime_error(std::string("invalid UUID in ") + key);
}

Digest digest_field(const Json& object, const char* key) {
    if (const auto digest = parse_digest(string_field(object, key))) {
        return *digest;
    }
    throw std::runtime_error(std::string("invalid token SHA-256 in ") + key);
}

std::vector<std::string> rtc_urls(const Json& rtc, const char* key, std::string_view scheme,
                                  std::string_view secure_scheme) {
    if (!rtc.contains(key)) {
        return {};
    }
    const auto urls = rtc[key];
    if (!urls.is_array()) {
        throw std::runtime_error(std::string("expected URL array in rtc.") + key);
    }
    std::vector<std::string> result;
    for (std::size_t index = 0; index < urls.json_size(); ++index) {
        const auto item = urls[index];
        if (!item.is_string()) {
            throw std::runtime_error(std::string("expected URL string in rtc.") + key);
        }
        auto url = item.as_string();
        const auto colon = url.find(':');
        if (colon == url.npos || colon + 1 == url.size() ||
            (url.substr(0, colon) != scheme && url.substr(0, colon) != secure_scheme) ||
            std::ranges::any_of(url, [](unsigned char c) { return c <= ' ' || c == 127; })) {
            throw std::runtime_error(std::string("invalid URL in rtc.") + key);
        }
        result.push_back(std::move(url));
    }
    return result;
}

// Provider and callback origins come only from the operator. Plain HTTP is local development only.
bool valid_web_origin(std::string_view origin) {
    const bool tls = origin.starts_with("https://");
    if (!tls && !origin.starts_with("http://")) {
        return false;
    }
    auto host = origin.substr(tls ? 8 : 7);
    if (const auto colon = host.find(':'); colon != host.npos) {
        auto port = host.substr(colon + 1);
        unsigned int parsed = 0;
        auto [end, error] = std::from_chars(port.data(), port.data() + port.size(), parsed);
        if (error != std::errc{} || end != port.data() + port.size() || !parsed || parsed > 65535) {
            return false;
        }
        host = host.substr(0, colon);
    }
    return !host.empty() && host.find_first_not_of(
        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-") == host.npos &&
        (tls || host == "127.0.0.1" || host == "localhost");
}

PasskeyConfig passkey_config(std::string origin) {
    constexpr auto kInvalidOrigin =
        "passkey_origin must be a canonical HTTPS origin or http://localhost";
    if (!valid_web_origin(origin)) {
        throw std::runtime_error(kInvalidOrigin);
    }
    const bool tls = origin.starts_with("https://");
    auto host = std::string_view(origin).substr(tls ? 8 : 7);
    const auto colon = host.find(':');
    const auto port = colon == host.npos ? std::string_view{} : host.substr(colon + 1);
    host = host.substr(0, colon);
    const auto dot = host.find_last_of('.');
    const auto last_label = dot == host.npos ? host : host.substr(dot + 1);
    if (host.size() > 253 || (!tls && host != "localhost") ||
        host.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789.-") != host.npos ||
        host.starts_with('.') || host.contains("..") || last_label.empty() ||
        last_label.find_first_not_of("0123456789") == last_label.npos ||
        (!port.empty() && (port.starts_with('0') || port == (tls ? "443" : "80")))) {
        throw std::runtime_error(kInvalidOrigin);
    }
    std::string rp_id(host);
    return {std::move(origin), std::move(rp_id)};
}

RtcConfig rtc_config(const Json& rtc) {
    if (!rtc.is_object()) {
        throw std::runtime_error("rtc must be an object");
    }
    RtcConfig result;
    result.stun_urls = rtc_urls(rtc, "stun_urls", "stun", "stuns");
    result.turn_urls = rtc_urls(rtc, "turn_urls", "turn", "turns");
    if (rtc.contains("turn_shared_secret")) {
        result.turn_shared_secret = string_field(rtc, "turn_shared_secret");
    }
    if (rtc.contains("turn_ttl_seconds")) {
        const auto ttl = json_integer(rtc["turn_ttl_seconds"]);
        if (!ttl || *ttl <= 0 || *ttl > std::numeric_limits<std::uint32_t>::max()) {
            throw std::runtime_error("rtc.turn_ttl_seconds must be a positive 32-bit integer");
        }
        result.turn_ttl_seconds = *ttl;
    }
    return result;
}

struct FreeJson {
    void operator()(yyjson_doc* doc) const noexcept { yyjson_doc_free(doc); }
};

bool valid_tree(yyjson_val* node, std::size_t depth) {
    if (depth > kJsonDepth) {
        return false;
    }
    if (yyjson_is_obj(node)) {
        std::unordered_set<std::string_view> keys;
        auto fields = yyjson_obj_iter_with(node);
        while (auto* key = yyjson_obj_iter_next(&fields)) {
            const std::string_view name(yyjson_get_str(key), yyjson_get_len(key));
            if (!keys.insert(name).second || !valid_tree(yyjson_obj_iter_get_val(key), depth + 1)) {
                return false;
            }
        }
    } else if (yyjson_is_arr(node)) {
        auto values = yyjson_arr_iter_with(node);
        while (auto* value = yyjson_arr_iter_next(&values)) {
            if (!valid_tree(value, depth + 1)) {
                return false;
            }
        }
    }
    return true;
}

} // namespace

std::optional<Json> parse_json(std::string_view input) {
    std::unique_ptr<yyjson_doc, FreeJson> parsed(yyjson_read(input.data(), input.size(), 0));
    if (!parsed || !valid_tree(yyjson_doc_get_root(parsed.get()), 0)) {
        return std::nullopt;
    }
    return Json(parsed.get());
}

std::optional<Sequence> json_integer(const Json& value) {
    if (!value.is_number()) {
        return std::nullopt;
    }
    const auto raw = value.dump();
    Sequence result = 0;
    const auto* end = raw.data() + raw.size();
    const auto [next, ec] = std::from_chars(raw.data(), end, result);
    return ec == std::errc{} && next == end && result >= 0 ? std::optional(result) : std::nullopt;
}

std::optional<Id> parse_id(std::string_view input) {
    if (input.size() != 36) {
        return std::nullopt;
    }
    Id id;
    std::size_t offset = 0;
    for (std::size_t i = 0; i < id.bytes.size(); ++i) {
        if (i == 4 || i == 6 || i == 8 || i == 10) {
            if (input[offset++] != '-') {
                return std::nullopt;
            }
        }
        const auto byte = hex_byte(input[offset], input[offset + 1]);
        if (!byte) {
            return std::nullopt;
        }
        id.bytes[i] = static_cast<std::byte>(*byte);
        offset += 2;
    }
    return id;
}

std::string encode_id(Id id) {
    std::string result;
    result.reserve(36);
    for (std::size_t i = 0; i < id.bytes.size(); ++i) {
        if (i == 4 || i == 6 || i == 8 || i == 10) {
            result.push_back('-');
        }
        const auto byte = std::to_integer<unsigned int>(id.bytes[i]);
        result.push_back(kHex[byte >> 4]);
        result.push_back(kHex[byte & 0xf]);
    }
    return result;
}

Config load_config(const std::filesystem::path& path) {
    std::ifstream file(path, std::ios::binary);
    std::string text(kConfigBytes + 1, '\0');
    file.read(text.data(), static_cast<std::streamsize>(text.size()));
    if (!file.eof() || file.bad() || file.gcount() <= 0) {
        throw std::runtime_error("cannot read config or config exceeds 128 KiB");
    }
    text.resize(static_cast<std::size_t>(file.gcount()));
    const auto parsed = parse_json(text);
    if (!parsed || !parsed->is_object()) {
        throw std::runtime_error("config must be a JSON object");
    }
    const auto& doc = *parsed;
    Config config{};
    config.generation = id_field(doc, "generation");
    config.operator_digest = digest_field(doc, "operator_token_sha256");

    if (doc.contains("port")) {
        const auto port = json_integer(doc["port"]);
        if (!port || *port > 65535) {
            throw std::runtime_error("port must be an integer in [0, 65535]");
        }
        config.port = static_cast<std::uint16_t>(*port);
    }

    if (doc.contains("allowed_origins")) {
        const auto origins = doc["allowed_origins"];
        if (!origins.is_array() || origins.json_size() > 32) {
            throw std::runtime_error("allowed_origins must contain at most 32 origins");
        }
        for (std::size_t index = 0; index < origins.json_size(); ++index) {
            const auto origin = origins[index].as_string();
            if ((!origin.starts_with("http://") && !origin.starts_with("https://")) ||
                origin.find_first_of("/?#@ \t\r\n", origin.find("://") + 3) != origin.npos ||
                origin.ends_with("://")) {
                throw std::runtime_error("invalid allowed_origins entry");
            }
            config.allowed_origins.push_back(origin);
        }
    }
    if (doc.contains("rate_limit")) {
        const auto limits = doc["rate_limit"];
        if (!limits.is_object()) {
            throw std::runtime_error("rate_limit must be an object");
        }
        const auto load_limit = [&](const char* key, unsigned int& target) {
            if (limits.contains(key)) {
                const auto value = json_integer(limits[key]);
                if (!value || *value == 0 || *value > 100000) {
                    throw std::runtime_error("rate_limit values must be integers in [1, 100000]");
                }
                target = static_cast<unsigned int>(*value);
            }
        };
        load_limit("auth", config.rate_limit.auth);
        load_limit("writes", config.rate_limit.writes);
        load_limit("claims", config.rate_limit.claims);
    }

    if (doc.contains("github")) {
        const auto settings = doc["github"];
        const auto origin =
            settings.contains("origin") ? string_field(settings, "origin") : "https://github.com";
        const auto public_origin = string_field(settings, "public_origin");
        const auto client_id = string_field(settings, "client_id");
        const auto* secret = std::getenv("LIM_GITHUB_CLIENT_SECRET");
        if (!valid_web_origin(origin) || !valid_web_origin(public_origin) || client_id.empty() ||
            client_id.size() > 128 || !secret || !*secret) {
            throw std::runtime_error("invalid github settings or missing LIM_GITHUB_CLIENT_SECRET");
        }
        config.github =
            GithubConfig{origin, client_id, secret, public_origin + "/auth/github/callback"};
    }
    if (doc.contains("rtc")) {
        config.rtc = rtc_config(doc["rtc"]);
    }
    if (doc.contains("passkey_origin")) {
        config.passkey = passkey_config(string_field(doc, "passkey_origin"));
        config.allowed_origins.push_back(config.passkey->origin);
    }
    if (!doc.contains("storage")) {
        throw std::runtime_error("missing config storage object");
    }
    const auto storage = doc["storage"];
    const auto backend = string_field(storage, "backend");
    if (backend == "sqlite") {
        const auto name = string_field(storage, "file");
        if (name.empty() || name == ":memory:" || name.find('\0') != std::string::npos) {
            throw std::runtime_error("SQLite file must be a persistent path");
        }
        config.storage = SqliteOptions{path.parent_path() / std::filesystem::path(name)};
    } else if (backend == "postgresql") {
        const auto* conninfo = std::getenv("LIM_SERVER_PG");
        if (!conninfo || *conninfo == '\0') {
            throw std::runtime_error("set LIM_SERVER_PG to the dedicated PostgreSQL database");
        }
        config.storage = PostgresOptions{conninfo};
    } else {
        throw std::runtime_error("storage backend must be sqlite or postgresql");
    }

    if (!doc.contains("devices")) {
        throw std::runtime_error("missing config devices array");
    }
    const auto devices = doc["devices"];
    if (!devices.is_array() || devices.json_size() > kDeviceLimit) {
        throw std::runtime_error("devices must be an array of at most 256 records");
    }
    for (std::size_t index = 0; index < devices.json_size(); ++index) {
        const auto entry = devices[index];
        const Session session{id_field(entry, "account"), id_field(entry, "device"),
                              config.generation, id_field(entry, "credential")};
        const auto digest = digest_field(entry, "token_sha256");
        const auto collision = std::ranges::any_of(config.devices, [&](const Device& known) {
            return known.session.device == session.device ||
                   known.session.credential == session.credential || known.token_digest == digest;
        });
        if (collision || digest == config.operator_digest) {
            throw std::runtime_error("duplicate device, credential or token digest");
        }
        config.devices.push_back(Device{session, digest});
    }
    return config;
}

Principal authenticate(const Config& config, std::string_view token) {
    if (!parse_digest(token)) {
        return {};
    }
    Digest digest{};
    unsigned int size = 0;
    if (EVP_Digest(token.data(), token.size(), digest.data(), &size, EVP_sha256(), nullptr) != 1 ||
        size != digest.size()) {
        throw std::runtime_error("cannot hash bearer token");
    }
    Principal principal;
    principal.is_operator =
        CRYPTO_memcmp(digest.data(), config.operator_digest.data(), digest.size()) == 0;
    for (const auto& device : config.devices) {
        if (CRYPTO_memcmp(digest.data(), device.token_digest.data(), digest.size()) == 0) {
            principal.session = device.session;
        }
    }
    return principal;
}

Principal authenticate(Store& store, const Config& config, std::string_view token) {
    auto principal = authenticate(config, token);
    if (principal.is_operator || principal.session) {
        return principal;
    }
    const auto digest = secret_digest(token);
    if (!digest) {
        return {};
    }
    const auto context = store.access_session(*digest, current_time());
    if (!context) {
        return {};
    }
    principal.session = context->session;
    principal.login = context->login;
    principal.access_expires = context->access_expires;
    principal.username = context->username;
    principal.display_name = context->display_name;
    principal.account_session = true;
    return principal;
}

Result<Principal> authenticate_device(Store& store, const Config& config, std::string_view token,
                                      Id generation) {
    auto principal = authenticate(config, token);
    if (!principal.session) {
        const auto digest = secret_digest(token);
        if (!digest || principal.is_operator) {
            return std::unexpected(Failure{Error::Unauthenticated, std::nullopt});
        }
        const auto context = store.access_session(*digest, current_time());
        if (!context) {
            return std::unexpected(context.error());
        }
        principal.session = context->session;
        principal.login = context->login;
        principal.access_expires = context->access_expires;
        principal.account_session = true;
    }
    if (principal.session->generation != generation) {
        return std::unexpected(Failure{Error::RecoveryRequired, std::nullopt});
    }
    if (const auto checked = store.check_session(*principal.session); !checked) {
        return std::unexpected(checked.error());
    }
    return principal;
}

} // namespace lim::server
