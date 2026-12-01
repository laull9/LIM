#pragma once

#include <charconv>
#include <map>
#include <mutex>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>

#include "byte_budget.hpp"

#define CINATRA_LOG_INFO cinatra::NULL_LOGGER
#define CINATRA_LOG_DEBUG cinatra::NULL_LOGGER
#include <asio/streambuf.hpp>
#include <cinatra/coro_http_request.hpp>
#include <cinatra/ylt/coro_io/coro_io.hpp>

namespace lim::server_detail {

inline ByteBudget http_buffers{ByteBudget::kHttpBytes};

// Cinatra reads fixed-length bodies before dispatch. Extend its parser only at the
// connection boundary so upload reads can reserve capacity before the allocation.
class HttpParser : public cinatra::http_parser {
  public:
    ~HttpParser() { release_body(); }

    int parse_request(const char* data, std::size_t size, int last_length) {
        release_body();
        const auto result = cinatra::http_parser::parse_request(data, size, last_length);
        if (result <= 0) {
            return result;
        }
        const auto length = validated_body_size();
        if (length > 0 && tracked_body()) {
            std::lock_guard lock(requests_mutex_);
            requests_.emplace(get_headers().data(), this);
            reserved_ = static_cast<std::size_t>(length);
            rejected_ = !lease_.try_reserve(reserved_);
        }
        return result;
    }

    std::int64_t body_len() const { return rejected_ ? 0 : validated_body_size(); }

    void release_body() {
        if (reserved_ > 0) {
            std::lock_guard lock(requests_mutex_);
            requests_.erase(get_headers().data());
            if (!rejected_) {
                lease_.release(reserved_);
            }
        }
        reserved_ = 0;
        rejected_ = false;
    }

    bool rejected() const { return rejected_; }

    static HttpParser* find(const cinatra::coro_http_request& request) {
        std::lock_guard lock(requests_mutex_);
        const auto found = requests_.find(request.get_headers().data());
        return found == requests_.end() ? nullptr : found->second;
    }

  private:
    static inline std::mutex requests_mutex_;
    static inline std::map<const void*, HttpParser*> requests_;

    bool mls_body() const {
        const auto path = url();
        return path == "/v1/conversations" || path == "/v1/key-packages" ||
               (path.starts_with("/v1/conversations/") && path.ends_with("/commits"));
    }

    bool tracked_body() const {
        const auto path = url();
        return mls_body() ||
#ifdef LIM_GRPC_RPC
               path.starts_with("/lim.rpc.v1.Chat/") ||
#endif
               (path.starts_with("/v1/conversations/") &&
                (path.ends_with("/media") || path.find("/media-uploads") != path.npos));
    }

    std::int64_t validated_body_size() const {
        const auto field = get_header_value("content-length");
        if (field.empty()) {
            return 0;
        }
        std::uint64_t length = 0;
        const auto* end = field.data() + field.size();
        const auto [last, error] = std::from_chars(field.data(), end, length);
        if (error != std::errc{} || last != end || length > (mls_body() ? 2048U : 512U) * 1024U) {
            return -1;
        }
        return static_cast<std::int64_t>(length);
    }

    ByteBudget::Lease lease_{http_buffers};
    std::size_t reserved_ = 0;
    bool rejected_ = false;
};

} // namespace lim::server_detail

namespace coro_io {

// The pinned Cinatra connection may attempt another header read after local close.
// Present that shutdown as EOF, and preserve read failures on still-open sockets.
inline async_simple::coro::Lazy<std::pair<std::error_code, std::size_t>>
async_read_until(asio::ip::tcp::socket& socket, asio::streambuf& buffer,
                 asio::string_view delimiter) noexcept {
    if (!socket.is_open()) {
        co_return std::pair<std::error_code, std::size_t>{asio::error::eof, 0};
    }
    callback_awaitor<std::pair<std::error_code, std::size_t>> awaiter;
    co_return co_await awaiter.await_resume([&](auto handler) {
        asio::async_read_until(socket, buffer, delimiter,
                               [&socket, handler](std::error_code error, std::size_t size) {
                                   if ((error == asio::error::bad_descriptor ||
                                        error == asio::error::operation_aborted) &&
                                       !socket.is_open()) {
                                       error = asio::error::eof;
                                   }
                                   handler.set_value_then_resume(error, size);
                               });
    });
}

} // namespace coro_io

// Cinatra upgrades before calling the route and echoes the entire subprotocol offer.
// The LIM route owns the handshake so it can authorize Origin and select lim.v1 first.
#define http_parser ::lim::server_detail::HttpParser
#define is_upgrade() get_method().empty()
#include <cinatra/coro_http_connection.hpp>
#undef is_upgrade
#undef http_parser

#include <cinatra/coro_http_server.hpp>

namespace lim::server {

using Request = cinatra::coro_http_request;
using Response = cinatra::coro_http_response;
using Status = cinatra::status_type;

template <typename T = void> using Task = async_simple::coro::Lazy<T>;

inline std::string_view path_param(const Request& request, const char* name) {
    const auto found = request.params_.find(name);
    return found == request.params_.end() ? std::string_view{} : found->second;
}

} // namespace lim::server
