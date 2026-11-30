module;
#include <array>
#include <expected>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include <openssl/evp.h>
#include <openssl/hmac.h>

export module lim.server.rtc;
import lim.server.encoding;
import lim.server.json;
import lim.server.auth;
import lim.server.binary;
import lim.server.config;
import lim.storage;

export namespace lim::server {

WireReply ice_servers(Store& store, const Config& config, std::string_view token, Id generation);

} // namespace lim::server

namespace lim::server {
namespace {

Json server_urls(const std::vector<std::string>& urls) {
    auto server = Json::object();
    auto list = Json::array();
    for (const auto& url : urls) {
        list.push_back(url);
    }
    server.set("urls", list);
    return server;
}

std::string turn_credential(std::string_view secret, std::string_view username) {
    std::array<unsigned char, 20> digest{};
    unsigned int size = 0;
    if (!HMAC(EVP_sha1(), secret.data(), static_cast<int>(secret.size()),
              reinterpret_cast<const unsigned char*>(username.data()), username.size(),
              digest.data(), &size) ||
        size != digest.size()) {
        throw std::runtime_error("cannot sign TURN credential");
    }
    return base64_encode(
        std::string_view(reinterpret_cast<const char*>(digest.data()), digest.size()));
}

} // namespace

WireReply ice_servers(Store& store, const Config& config, std::string_view token, Id generation) {
    const auto principal = authenticate_device(store, config, token, generation);
    if (!principal) {
        return wire_error(principal.error());
    }
    const auto& rtc = config.rtc;
    auto servers = Json::array();
    if (!rtc.stun_urls.empty()) {
        servers.push_back(server_urls(rtc.stun_urls));
    }
    if (!rtc.turn_urls.empty() && !rtc.turn_shared_secret.empty()) {
        auto turn = server_urls(rtc.turn_urls);
        const auto username = std::to_string(current_time() + rtc.turn_ttl_seconds) + ":" +
                              encode_id(principal->session->account).substr(0, 8);
        turn.set("username", username);
        turn.set("credential", turn_credential(rtc.turn_shared_secret, username));
        servers.push_back(turn);
    }
    auto payload = Json::object();
    payload.set("ice_servers", servers);
    payload.set("ttl_seconds", rtc.turn_ttl_seconds);
    return {200, payload.dump()};
}

} // namespace lim::server
