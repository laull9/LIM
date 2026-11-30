module;
#include <cstddef>
#include <curl/curl.h>
#include <expected>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

export module lim.server.github;
import lim.server.json;
import lim.server.config;
import lim.storage;

export namespace lim::server {
[[nodiscard]] Result<LoginProof> exchange_github_code(const GithubConfig& config,
                                                      const Json& request);
}

namespace lim::server {
namespace {

struct CurlRuntime {
    bool ready = curl_global_init(CURL_GLOBAL_DEFAULT) == CURLE_OK;
    ~CurlRuntime() {
        if (ready) {
            curl_global_cleanup();
        }
    }
};

std::size_t append_body(char* bytes, std::size_t size, std::size_t count, void* target) noexcept {
    auto& body = *static_cast<std::string*>(target);
    if (size != 1 || count > 64 * 1024 - body.size()) {
        return 0;
    }
    try {
        body.append(bytes, count);
        return count;
    } catch (...) {
        return 0;
    }
}

Result<Json> github_request(const std::string& url, const std::string& form,
                            const std::string& token) {
    static const CurlRuntime runtime;
    using Handle = std::unique_ptr<CURL, decltype(&curl_easy_cleanup)>;
    Handle handle(runtime.ready ? curl_easy_init() : nullptr, curl_easy_cleanup);
    std::unique_ptr<curl_slist, decltype(&curl_slist_free_all)> headers(nullptr,
                                                                        curl_slist_free_all);
    const auto add_header = [&](const std::string& value) {
        auto* list = curl_slist_append(headers.get(), value.c_str());
        if (!list) {
            return false;
        }
        (void)headers.release();
        headers.reset(list);
        return true;
    };
    if (!handle || !add_header("Accept: application/json") ||
        (!token.empty() && !add_header("Authorization: Bearer " + token))) {
        return std::unexpected(Failure{Error::TemporarilyUnavailable, {}});
    }
    std::string body;
    auto* curl = handle.get();
    curl_easy_setopt(curl, CURLOPT_URL, url.c_str());
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers.get());
    curl_easy_setopt(curl, CURLOPT_USERAGENT, "LIM-GitHub-login");
    curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR, "http,https");
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, 3000L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, 6500L);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, append_body);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &body);
    if (!form.empty()) {
        curl_easy_setopt(curl, CURLOPT_POSTFIELDS, form.c_str());
    }
    long status = 0;
    if (curl_easy_perform(curl) != CURLE_OK ||
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status) != CURLE_OK || status >= 500 ||
        status == 429 || status == 403) {
        return std::unexpected(Failure{Error::TemporarilyUnavailable, {}});
    }
    const auto json = parse_json(body);
    if (status != 200 || !json || !json->is_object()) {
        return std::unexpected(Failure{Error::Unauthenticated, {}});
    }
    return *json;
}

std::string form_value(std::string_view value) {
    constexpr std::string_view hex = "0123456789ABCDEF";
    std::string encoded;
    for (const unsigned char c : value) {
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
            c == '-' || c == '_' || c == '.' || c == '~') {
            encoded += static_cast<char>(c);
        } else {
            encoded += '%';
            encoded += hex[c >> 4];
            encoded += hex[c & 15];
        }
    }
    return encoded;
}

} // namespace

Result<LoginProof> exchange_github_code(const GithubConfig& config, const Json& request) {
    if (!request.is_object() || !request.contains("code") || !request["code"].is_string() ||
        !request.contains("verifier") || !request["verifier"].is_string()) {
        return std::unexpected(Failure{Error::InvalidArgument, {}});
    }
    const auto code = request["code"].as_string();
    const auto verifier = request["verifier"].as_string();
    if (code.empty() || code.size() > 256 || verifier.size() < 43 || verifier.size() > 128 ||
        verifier.find_first_not_of(
            "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~") !=
            verifier.npos) {
        return std::unexpected(Failure{Error::InvalidArgument, {}});
    }
    const auto form = "client_id=" + form_value(config.client_id) +
                      "&client_secret=" + form_value(config.client_secret) +
                      "&redirect_uri=" + form_value(config.redirect_uri) +
                      "&code=" + form_value(code) + "&code_verifier=" + form_value(verifier);
    const auto exchange = github_request(config.origin + "/login/oauth/access_token", form, {});
    if (!exchange) {
        return std::unexpected(exchange.error());
    }
    if (!exchange->contains("access_token") || !(*exchange)["access_token"].is_string()) {
        return std::unexpected(Failure{Error::Unauthenticated, {}});
    }
    const auto token = (*exchange)["access_token"].as_string();
    if (token.empty() || token.size() > 2048 || token.find_first_of("\r\n") != token.npos) {
        return std::unexpected(Failure{Error::Unauthenticated, {}});
    }
    const auto api = config.origin == "https://github.com" ? "https://api.github.com/user"
                                                           : config.origin + "/api/v3/user";
    const auto profile = github_request(api, {}, token);
    if (!profile) {
        return std::unexpected(profile.error());
    }
    const auto id = profile->contains("id") ? json_integer((*profile)["id"]) : std::nullopt;
    if (!id || *id <= 0 || !profile->contains("login") || !(*profile)["login"].is_string()) {
        return std::unexpected(Failure{Error::Unauthenticated, {}});
    }
    const auto handle = (*profile)["login"].as_string();
    if (handle.empty() || handle.size() > 100) {
        return std::unexpected(Failure{Error::Unauthenticated, {}});
    }
    return LoginProof{{}, config.origin, *id, handle};
}

} // namespace lim::server
