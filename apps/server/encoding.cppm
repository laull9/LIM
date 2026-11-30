module;
#include <cstddef>
#include <limits>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>

#include <openssl/evp.h>

export module lim.server.encoding;

export namespace lim::server {

bool valid_utf8(std::string_view input) noexcept {
    while (!input.empty()) {
        const auto lead = static_cast<unsigned char>(input.front());
        input.remove_prefix(1);
        if (lead <= 0x7f) {
            continue;
        }
        if (lead < 0xc2 || lead > 0xf4) {
            return false;
        }
        const std::size_t tail = lead <= 0xdf ? 1 : lead <= 0xef ? 2 : 3;
        if (input.size() < tail) {
            return false;
        }
        const auto next = static_cast<unsigned char>(input.front());
        if ((lead == 0xe0 && next < 0xa0) || (lead == 0xed && next > 0x9f) ||
            (lead == 0xf0 && next < 0x90) || (lead == 0xf4 && next > 0x8f)) {
            return false;
        }
        for (const unsigned char byte : input.substr(0, tail)) {
            if (byte < 0x80 || byte > 0xbf) {
                return false;
            }
        }
        input.remove_prefix(tail);
    }
    return true;
}

std::string base64_encode(std::string_view input) {
    if (input.empty()) {
        return {};
    }
    if (input.size() > static_cast<std::size_t>(std::numeric_limits<int>::max() / 4) * 3) {
        throw std::length_error("Base64 output is too large");
    }
    const auto size = (input.size() + 2) / 3 * 4;
    std::string output(size + 1, '\0');
    const auto written = EVP_EncodeBlock(reinterpret_cast<unsigned char*>(output.data()),
                                         reinterpret_cast<const unsigned char*>(input.data()),
                                         static_cast<int>(input.size()));
    if (written < 0 || static_cast<std::size_t>(written) != size) {
        throw std::runtime_error("Base64 encoding failed");
    }
    output.resize(size);
    return output;
}

std::optional<std::string> base64_decode(std::string_view input, std::size_t limit) {
    if (input.empty() || input.size() % 4 != 0 ||
        input.size() > static_cast<std::size_t>(std::numeric_limits<int>::max())) {
        return std::nullopt;
    }
    const std::size_t padding = input.ends_with("==") ? 2 : input.ends_with('=') ? 1 : 0;
    const auto size = input.size() / 4 * 3;
    if (size - padding > limit) {
        return std::nullopt;
    }
    std::string output(size, '\0');
    const auto decoded = EVP_DecodeBlock(reinterpret_cast<unsigned char*>(output.data()),
                                         reinterpret_cast<const unsigned char*>(input.data()),
                                         static_cast<int>(input.size()));
    if (decoded < 0 || static_cast<std::size_t>(decoded) != size) {
        return std::nullopt;
    }
    output.resize(size - padding);
    // The wire format requires canonical padding and unused bits, so compare the round trip.
    return base64_encode(output) == input ? std::optional(std::move(output)) : std::nullopt;
}

} // namespace lim::server
