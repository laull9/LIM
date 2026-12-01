module;
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <csignal>
#include <cstddef>
#include <cstdint>
#include <exception>
#include <expected>
#include <functional>
#include <iostream>
#include <memory>
#include <mutex>
#include <optional>
#include <semaphore>
#include <span>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>

#include "cinatra.hpp"
#include <asio/signal_set.hpp>

#include <asio/thread_pool.hpp>

export module lim.server.http;
import lim.server.json;
import lim.server.auth;
import lim.server.github;
import lim.server.binary;
import lim.server.budget;
import lim.server.config;
import lim.server.contract;
import lim.server.hub;
import lim.server.media;
import lim.server.mls;
import lim.server.rate;
import lim.server.rpc;
import lim.server.rtc;
import lim.server.websocket;
#ifdef LIM_GRPC_RPC
import lim.server.grpc_transport;
#endif
import lim.storage;

export namespace lim::server {

// Listens on IPv4 loopback and runs database calls on one bounded worker queue.
int serve(const Config& config, Store& store);

} // namespace lim::server

namespace lim::server {
namespace {

using namespace std::chrono_literals;

constexpr std::size_t kBinaryPageBuffer = 2 * (kPageBytes + kPageEvents * kHeaderBytes);

WireReply overloaded() { return wire_error({Error::Overloaded, std::nullopt}); }

bool same_ascii(std::string_view a, std::string_view b) {
    const auto lowercase = [](char c) { return c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c; };
    return std::ranges::equal(a, b,
                              [lowercase](char x, char y) { return lowercase(x) == lowercase(y); });
}

std::string_view bearer_token(std::string_view authorization) {
    constexpr std::string_view scheme = "Bearer ";
    if (!same_ascii(authorization.substr(0, scheme.size()), scheme)) {
        return {};
    }
    const auto token = authorization.substr(scheme.size());
    const auto first = token.find_first_not_of(' ');
    return first == token.npos ? std::string_view{} : token.substr(first);
}

bool media_type_is(std::string_view content_type, std::string_view expected) {
    const auto media_type = content_type.substr(0, content_type.find(';'));
    const auto last = media_type.find_last_not_of(" \t");
    return last != media_type.npos && same_ascii(media_type.substr(0, last + 1), expected);
}

void respond(Response& response, Status status, std::string body = {},
             std::string_view type = "application/json") {
    response.add_header("Cache-Control", "no-store");
    if (status != Status::no_content) {
        response.add_header("Content-Type", std::string(type));
    }
    response.set_status(status);
    response.set_content(std::move(body));
}

void respond_wire(Response& response, const Config& config, WireReply reply) {
    if (reply.up_to) {
        response.add_header("LIM-Generation", encode_id(config.generation));
        response.add_header("LIM-Up-To", std::to_string(*reply.up_to));
    }
    if (reply.status == 401) {
        response.add_header("WWW-Authenticate", "Bearer");
    }
    if (reply.status == 503 || reply.status == 429) {
        response.add_header("Retry-After", "1");
    }
    respond(response, static_cast<Status>(reply.status), std::move(reply.body), reply.type);
}

void respond_media(Response& response, MediaReply& reply) {
    response.add_header("X-Content-Type-Options", "nosniff");
    if (reply.cacheable) {
        response.add_header("Cache-Control", "private, max-age=3600");
    } else {
        response.add_header("Cache-Control", "no-store");
    }
    if (reply.accept_ranges) {
        response.add_header("Accept-Ranges", "bytes");
    }
    if (!reply.content_disposition.empty()) {
        response.add_header("Content-Disposition", reply.content_disposition);
    }
    if (!reply.content_range.empty()) {
        response.add_header("Content-Range", reply.content_range);
    }
    if (reply.status == 401) {
        response.add_header("WWW-Authenticate", "Bearer");
    }
    if (reply.status == 503 || reply.status == 429) {
        response.add_header("Retry-After", "1");
    }
    if (reply.status != 204 && reply.status != 416) {
        response.add_header("Content-Type", reply.type);
    }
    const auto status = static_cast<Status>(reply.status);
    if (reply.bytes.empty()) {
        response.set_status(status);
        response.set_content(std::move(reply.body));
    } else {
        response.set_status_and_content_view(
            status, std::string_view(reinterpret_cast<const char*>(reply.bytes.data()),
                                     reply.bytes.size()));
    }
}

struct HeaderCounts {
    unsigned int length = 0;
    unsigned int authorization = 0;
    unsigned int generation = 0;
    bool transfer_encoding = false;
};

HeaderCounts count_headers(const Request& request) {
    HeaderCounts counts;
    for (const auto& header : request.get_headers()) {
        counts.length += same_ascii(header.name, "Content-Length");
        counts.authorization += same_ascii(header.name, "Authorization");
        counts.generation += same_ascii(header.name, "LIM-Generation");
        counts.transfer_encoding |= same_ascii(header.name, "Transfer-Encoding");
    }
    return counts;
}

Task<> reject_framing(Request& request, Response& response) {
    response.set_status_and_content(Status::bad_request, "");
    response.set_keepalive(false);
    response.set_delay(true);
    co_await request.get_conn()->reply();
    request.get_conn()->close();
}

class RequestBody {
  public:
    explicit RequestBody(const Request& request)
        : parser_(server_detail::HttpParser::find(request)) {}
    RequestBody(const RequestBody&) = delete;
    RequestBody& operator=(const RequestBody&) = delete;
    ~RequestBody() {
        if (parser_) {
            parser_->release_body();
        }
    }

    bool rejected() const { return parser_ && parser_->rejected(); }

  private:
    server_detail::HttpParser* parser_;
};

Task<> reject_body_budget(Request& request, Response& response,
                                const Config& config) {
    respond_wire(response, config, overloaded());
    response.set_keepalive(false);
    response.set_delay(true);
    co_await request.get_conn()->reply();
    request.get_conn()->close();
}

Task<> write_reply(Request& request, Response& response) {
    const auto connection = request.get_conn()->weak_from_this();
    asio::steady_timer deadline(request.get_conn()->get_executor()->get_asio_executor());
    deadline.expires_after(5s);
    deadline.async_wait([connection](const std::error_code& error) {
        if (!error) {
            if (const auto conn = connection.lock()) {
                conn->close();
            }
        }
    });
    response.set_delay(true);
    co_await request.get_conn()->reply();
    deadline.cancel();
}

template <std::ptrdiff_t Limit> struct Slot {
    std::counting_semaphore<Limit>& slots;
    ~Slot() { slots.release(); }
};

class RequestLifetime {
  public:
    bool enter() {
        const std::lock_guard lock(mutex_);
        if (stopping_) {
            return false;
        }
        ++active_;
        return true;
    }

    void leave() {
        const std::lock_guard lock(mutex_);
        if (--active_ == 0) {
            drained_.notify_one();
        }
    }

    bool stopping() const { return stopping_.load(); }

    void stop() {
        const std::lock_guard lock(mutex_);
        stopping_ = true;
    }

    void wait() {
        std::unique_lock lock(mutex_);
        drained_.wait(lock, [this] { return active_ == 0; });
    }

  private:
    std::mutex mutex_;
    std::condition_variable drained_;
    std::atomic_bool stopping_{false};
    std::size_t active_ = 0;
};

class RequestGuard {
  public:
    explicit RequestGuard(RequestLifetime& lifetime)
        : lifetime_(lifetime), entered_(lifetime.enter()) {}
    RequestGuard(const RequestGuard&) = delete;
    RequestGuard& operator=(const RequestGuard&) = delete;

    ~RequestGuard() {
        if (entered_) {
            lifetime_.leave();
        }
    }

    explicit operator bool() const { return entered_; }

  private:
    RequestLifetime& lifetime_;
    bool entered_;
};

class Routes {
  public:
    Routes(const Config& config, Store& store)
        : config_(config), store_(store), rate_(config.rate_limit),
          github_worker_(config.github ? std::make_unique<asio::thread_pool>(2) : nullptr) {}

    void stop_and_wait() {
        requests_.stop();
#ifdef LIM_GRPC_RPC
        native_grpc_.reset();
#endif
        hub_.stop();
        requests_.wait();
    }

#ifdef LIM_GRPC_RPC
    void start_grpc() {
        if (!config_.grpc_port) {
            return;
        }
        native_grpc_ = std::make_unique<NativeGrpc>(store_, config_, hub_, rate_, server_detail::http_buffers,
            [this](std::function<void()> work) {
                if (!slots_.try_acquire()) {
                    return false;
                }
                try {
                    asio::post(worker_, [this, work = std::move(work)] {
                        const Slot slot{slots_};
                        work();
                    });
                } catch (const std::exception&) {
                    slots_.release();
                    return false;
                }
                return true;
            });
    }

    int grpc_port() const { return native_grpc_ ? native_grpc_->port() : 0; }

    Task<> grpc_web(Request& request, Response& response, ChatMethod method);
#endif

    Task<> ready(Request& request, Response& response) {
        const RequestGuard active(requests_);
        if (!active) {
            respond(response, Status::service_unavailable);
            co_return;
        }
        if (request.get_method() != "GET") {
            response.add_header("Allow", "GET");
            respond(response, Status::method_not_allowed);
            co_return;
        }
        if (!slots_.try_acquire()) {
            respond(response, Status::service_unavailable);
            co_return;
        }
        const Slot slot{slots_};
        try {
            const auto ready = co_await coro_io::post(
                [this] { return store_.check_generation(config_.generation).has_value(); },
                worker_.get_executor());
            if (ready.value()) {
                respond(response, Status::ok, R"({"status":"ready"})");
            } else {
                respond(response, Status::service_unavailable);
            }
        } catch (const std::exception&) {
            respond(response, Status::service_unavailable);
        }
    }

    Task<> websocket(Request& request, Response& response);
    Task<> rtc_ice_servers(Request& request, Response& response);
    void expire_calls() { hub_.expire_calls(); }
    void expire_media_uploads() {
        asio::post(worker_, [this] {
            constexpr Sequence lifetime = 24 * 60 * 60;
            const auto cutoff = std::max<Sequence>(0, current_time() - lifetime);
            const auto cleaned = store_.cleanup_stale_media_uploads(cutoff);
            if (!cleaned && !failure_info(cleaned.error().code).retryable) {
                std::cerr << "lim-server: cannot clean up expired media uploads\n";
            }
        });
    }
    Task<> mls(Request& request, Response& response, MlsRoute route);

    Task<> binary_send(Request& request, Response& response);
    Task<> binary_read(Request& request, Response& response);
    Task<> wait(Request& request, Response& response);
    Task<> media_upload(Request& request, Response& response);
    Task<> media_init(Request& request, Response& response);
    Task<> media_progress(Request& request, Response& response);
    Task<> media_chunk(Request& request, Response& response);
    Task<> media_complete(Request& request, Response& response);
    Task<> media_download(Request& request, Response& response);

    Task<> github_exchange(Request& request, Response& response) {
        const RequestGuard active(requests_);
        if (!active || !github_worker_) {
            respond(response, active ? Status::not_found : Status::service_unavailable);
            co_return;
        }
        const auto counts = count_headers(request);
        if (counts.transfer_encoding || counts.length > 1) {
            co_await reject_framing(request, response);
            co_return;
        }
        if (!media_type_is(request.get_header_value("Content-Type"), "application/json") ||
            request.get_body().size() > 1024) {
            respond_wire(response, config_, wire_error({Error::InvalidArgument, {}}));
            co_return;
        }
        const auto doc = parse_json(request.get_body());
        if (!doc) {
            respond_wire(response, config_, wire_error({Error::InvalidArgument, {}}));
            co_return;
        }
        if (!rate_.take(RateClass::Auth)) {
            respond_wire(response, config_, wire_rate_limited());
            co_return;
        }
        if (!github_slots_.try_acquire()) {
            respond_wire(response, config_, overloaded());
            co_return;
        }
        const Slot slot{github_slots_};
        try {
            auto exchange = co_await coro_io::post(
                [this, &doc] { return exchange_github_code(*config_.github, *doc); },
                github_worker_->get_executor());
            const auto& proof = exchange.value();
            if (!proof) {
                respond_wire(response, config_, wire_error(proof.error()));
                co_return;
            }
            co_await serve_wire(request, response, [this, &proof]() -> WireReply {
                const auto ticket = random_token();
                const auto digest = ticket ? secret_digest(*ticket) : std::nullopt;
                if (!digest) {
                    return wire_error({Error::TemporarilyUnavailable, {}});
                }
                const auto username = store_.issue_login_ticket(*proof, *digest, current_time());
                if (!username) {
                    return wire_error(username.error());
                }
                auto reply = Json::object();
                reply.set("ticket", *ticket);
                reply.set("username", *username);
                reply.set("handle", proof->handle);
                return {200, reply.dump()};
            });
        } catch (const std::exception&) {
            respond(response, Status::service_unavailable);
        }
    }

    Task<> rpc(Request& request, Response& response) {
        const RequestGuard active(requests_);
        if (!active) {
            respond(response, Status::service_unavailable);
            co_return;
        }
        if (request.get_method() != "POST") {
            response.add_header("Allow", "POST");
            respond(response, Status::method_not_allowed);
            co_return;
        }
        const auto counts = count_headers(request);
        if (counts.transfer_encoding || counts.length > 1) {
            co_await reject_framing(request, response);
            co_return;
        }
        if (!media_type_is(request.get_header_value("Content-Type"), "application/json")) {
            respond(response, Status::unsupported_media_type);
            co_return;
        }
        if (counts.authorization > 1) {
            respond(response, Status::bad_request);
            co_return;
        }
        const auto token = bearer_token(request.get_header_value("Authorization"));
        const auto body = request.get_body();
        if (body.size() > kRpcRequestBytes) {
            respond(response, Status::request_entity_too_large);
            co_return;
        }
        try {
            const auto doc = parse_json(body);
            if (doc && rpc_rate_class(*doc) == RateClass::Auth && !rate_.take(RateClass::Auth)) {
                response.add_header("Retry-After", "1");
                respond(response, static_cast<Status>(429), rpc_rate_error(*doc));
                co_return;
            }
            auto password = doc ? password_request(*doc) : std::nullopt;
            if (password) {
                if (!auth_slots_.try_acquire()) {
                    respond_wire(response, config_, overloaded());
                    co_return;
                }
                const Slot admission{auth_slots_};
                PasswordWork prepared{std::move(*password), {}, {}, false};
                if (!prepared.request.registration) {
                    auto lookup = co_await coro_io::post(
                        [this, &prepared] {
                            return store_.account_by_username(prepared.request.username);
                        },
                        worker_.get_executor());
                    prepared.account = std::move(lookup.value());
                }
                auto computation = co_await coro_io::post(
                    [&prepared] { run_password_work(prepared); }, auth_worker_.get_executor());
                computation.value();
                co_await reply_rpc(response, token, doc, &prepared);
                co_await write_reply(request, response);
                co_return;
            }
            if (!slots_.try_acquire()) {
                respond_wire(response, config_, overloaded());
                co_return;
            }
            const Slot admission{slots_};
            co_await reply_rpc(response, token, doc, nullptr);
            co_await write_reply(request, response);
            co_return;
        } catch (const std::exception&) {
            respond(response, Status::internal_server_error);
        }
    }

  private:
    Task<> reply_rpc(Response& response, std::string_view token,
                           const std::optional<Json>& doc, const PasswordWork* prepared) {
        auto outcome = co_await coro_io::post(
            [this, token, &doc, prepared] {
                return handle_rpc(store_, config_, token, doc, hub_, rate_, prepared);
            },
            worker_.get_executor());
        auto& reply = outcome.value();
        if (reply.limited) {
            response.add_header("Retry-After", "1");
            respond(response, Status::too_many_requests,
                    reply.body.value_or(R"({"code":"rate_limited","retryable":true})"));
        } else if (reply.body) {
            respond(response, Status::ok, std::move(*reply.body));
        } else {
            respond(response, Status::no_content);
        }
    }

    template <typename Operation>
    Task<> serve_wire(Request& request, Response& response, Operation operation) {
        if (!slots_.try_acquire()) {
            respond_wire(response, config_, wire_error({Error::Overloaded, std::nullopt}));
            co_return;
        }
        const Slot slot{slots_};
        try {
            auto outcome = co_await coro_io::post(std::move(operation), worker_.get_executor());
            respond_wire(response, config_, std::move(outcome.value()));
        } catch (const std::exception&) {
            respond(response, Status::internal_server_error);
        }
        co_await write_reply(request, response);
    }

    template <typename Operation>
    Task<> serve_media(Request& request, Response& response,
                             Operation operation) {
        if (!media_slots_.try_acquire()) {
            respond_wire(response, config_, overloaded());
            co_return;
        }
        const Slot slot{media_slots_};
        ByteBudget::Lease buffer(server_detail::http_buffers);
        try {
            auto outcome = co_await coro_io::post(
                [&operation, &buffer] { return operation(buffer); }, worker_.get_executor());
            respond_media(response, outcome.value());
            co_await write_reply(request, response);
        } catch (const std::exception&) {
            respond(response, Status::internal_server_error);
        }
    }

    const Config& config_;
    Store& store_;
    RequestLifetime requests_;
    NotificationHub hub_;
    RateLimiter rate_;
    ByteBudget hint_queue_{2 * 1024 * 1024};
    ByteBudget ws_input_{2 * 1024 * 1024};
    std::counting_semaphore<8> slots_{8};
    std::counting_semaphore<4> media_slots_{4};
    std::counting_semaphore<2> auth_slots_{2};
    std::counting_semaphore<256> waits_{256};
    std::counting_semaphore<512> ws_slots_{512};
    std::counting_semaphore<8> ws_db_slots_{8};
    asio::thread_pool worker_{1};
    asio::thread_pool auth_worker_{2};
    std::counting_semaphore<2> github_slots_{2};
    std::unique_ptr<asio::thread_pool> github_worker_;
#ifdef LIM_GRPC_RPC
    std::unique_ptr<NativeGrpc> native_grpc_;
#endif
};

#ifdef LIM_GRPC_RPC
Task<> Routes::grpc_web(Request& request, Response& response, ChatMethod method) {
    const RequestGuard active(requests_);
    const RequestBody request_body(request);
    if (request_body.rejected()) {
        co_await reject_body_budget(request, response, config_);
        co_return;
    }
    if (request.get_method() != "POST") {
        response.add_header("Allow", "POST");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length != 1 || counts.authorization > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    const auto mime = request.get_header_value("Content-Type");
    if (!media_type_is(mime, "application/grpc-web+proto") &&
        !media_type_is(mime, "application/grpc-web")) {
        respond(response, Status::unsupported_media_type);
        co_return;
    }
    GrpcWebReply reply;
    ByteBudget::Lease buffer(server_detail::http_buffers);
    const auto reserve = method == ChatMethod::Send ? kMessageBytes + 1024 : kBinaryPageBuffer;
    if (!active || !slots_.try_acquire()) {
        reply = grpc_web_error(Error::Overloaded);
    } else {
        const Slot slot{slots_};
        const auto token = bearer_token(request.get_header_value("Authorization"));
        const auto body = request.get_body();
        const auto accepts = request.get_header_value("grpc-accept-encoding");
        const auto gzip = accepts == "gzip" || accepts == "identity,gzip" || accepts == "gzip,identity";
        auto outcome = co_await coro_io::post([this, method, token, body, gzip, &buffer, reserve] {
            if (!buffer.try_reserve(reserve)) {
                return grpc_web_error(Error::Overloaded);
            }
            auto result = grpc_web_call(store_, config_, hub_, rate_, method, token, body, gzip);
            buffer.release(reserve - std::min(reserve, result.body.capacity()));
            return result;
        }, worker_.get_executor());
        reply = std::move(outcome.value());
    }
    if (reply.gzip) {
        response.add_header("grpc-encoding", "gzip");
    }
    respond(response, Status::ok, std::move(reply.body), "application/grpc-web+proto");
    co_await write_reply(request, response);
}
#endif

Task<> Routes::websocket(Request& request, Response& response) {
    const RequestGuard active(requests_);
    if (!active || !ws_slots_.try_acquire()) {
        respond_wire(response, config_, overloaded());
        co_return;
    }
    const Slot slot{ws_slots_};
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    co_await websocket_session(request, response, config_, store_, hub_, worker_, ws_db_slots_,
                               hint_queue_, ws_input_);
}

Task<> Routes::rtc_ice_servers(Request& request, Response& response) {
    const RequestGuard active(requests_);
    if (!active) {
        respond_wire(response, config_, overloaded());
        co_return;
    }
    if (request.get_method() != "GET") {
        response.add_header("Allow", "GET");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    const auto generation = parse_id(request.get_header_value("LIM-Generation"));
    if (!generation || counts.authorization > 1 || counts.generation != 1) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    const auto token = bearer_token(request.get_header_value("Authorization"));
    co_await serve_wire(request, response, [this, token, generation = *generation] {
        return ice_servers(store_, config_, token, generation);
    });
}

Task<> Routes::mls(Request& request, Response& response, MlsRoute route) {
    const RequestBody incoming(request);
    if (incoming.rejected()) {
        co_await reject_body_budget(request, response, config_);
        co_return;
    }
    const RequestGuard active(requests_);
    if (!active) {
        respond_wire(response, config_, overloaded());
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    const auto request_id = request.get_header_value("LIM-Request-Id");
    const bool get =
        route == MlsRoute::GetIdentity || route == MlsRoute::Welcome || route == MlsRoute::Catalog;
    const std::string method = get ? "GET" : "POST";
    if (request.get_method() != method) {
        response.add_header("Allow", method);
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto generation = parse_id(request.get_header_value("LIM-Generation"));
    const auto token = bearer_token(request.get_header_value("Authorization"));
    const auto id =
        route == MlsRoute::GetIdentity || route == MlsRoute::Welcome || route == MlsRoute::Commit
            ? parse_id(path_param(request, "id"))
            : std::optional(Id{});
    if (!generation || !id || counts.authorization > 1 || counts.generation != 1 ||
        request_id.size() > 128) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    if (token.empty()) {
        respond_wire(response, config_,
                     wire_error({Error::Unauthenticated, std::nullopt}, request_id));
        co_return;
    }
    if (!get && !media_type_is(request.get_header_value("Content-Type"), "application/json")) {
        respond(response, Status::unsupported_media_type);
        co_return;
    }
#ifdef LIM_GRPC_RPC
    if (route == MlsRoute::Catalog && config_.grpc_port) {
        response.add_header("LIM-RPC-Transport", "grpc-web");
    }
#endif
    const auto body = request.get_body();
    ByteBudget::Lease lease(server_detail::http_buffers);
    if (!lease.try_reserve(body.size() * 2)) {
        respond_wire(response, config_, overloaded());
        co_return;
    }
    co_await serve_wire(request, response,
                        [this, route, token, generation = *generation, id = *id, body, request_id] {
                            return handle_mls(store_, config_, hub_, rate_, route, token,
                                              generation, id, body, request_id);
                        });
}

Task<> Routes::binary_send(Request& request, Response& response) {
    const RequestGuard active(requests_);
    if (!active) {
        respond(response, Status::service_unavailable);
        co_return;
    }
    if (request.get_method() != "POST") {
        response.add_header("Allow", "POST");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    if (!media_type_is(request.get_header_value("Content-Type"), kRecordType)) {
        respond(response, Status::unsupported_media_type);
        co_return;
    }
    const auto conversation = parse_id(path_param(request, "id"));
    if (!conversation || *conversation == Id{} || counts.authorization > 1) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    std::optional<Id> generation;
    if (counts.generation > 0) {
        generation = parse_id(request.get_header_value("LIM-Generation"));
        if (counts.generation != 1 || !generation) {
            respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
            co_return;
        }
    }
    const auto token = bearer_token(request.get_header_value("Authorization"));
    const auto body = request.get_body();
    co_await serve_wire(request, response,
                        [this, token, conversation = *conversation, generation, body] {
                            return append_record(store_, config_, token, conversation, generation,
                                                 body, hub_, rate_);
                        });
}

struct ReadRequest {
    std::string_view token;
    Id generation;
    Read query;
};

std::optional<ReadRequest> read_request(Request& request, const HeaderCounts& counts) {
    const auto after = parse_sequence(request.get_query_value("after_seq"));
    const auto conversation = parse_id(path_param(request, "id"));
    const auto generation = parse_id(request.get_header_value("LIM-Generation"));
    if (!after || !conversation || *conversation == Id{} || !generation ||
        counts.authorization > 1 || counts.generation != 1) {
        return std::nullopt;
    }
    const auto upper = request.get_query_value("up_to");
    const auto up_to = parse_sequence(upper);
    if (!upper.empty() && !up_to) {
        return std::nullopt;
    }
    return ReadRequest{bearer_token(request.get_header_value("Authorization")),
                       *generation,
                       {*conversation, *after, up_to}};
}

Task<> Routes::binary_read(Request& request, Response& response) {
    const RequestGuard active(requests_);
    if (!active) {
        respond(response, Status::service_unavailable);
        co_return;
    }
    if (request.get_method() != "GET") {
        response.add_header("Allow", "GET");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    const auto params = read_request(request, counts);
    if (!params) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    ByteBudget::Lease buffer(server_detail::http_buffers);
    co_await serve_wire(request, response, [this, params = *params, &buffer] {
        if (!buffer.try_reserve(kBinaryPageBuffer)) {
            return overloaded();
        }
        auto reply = read_records(store_, config_, params.token, params.generation, params.query);
        buffer.release(kBinaryPageBuffer - reply.body.capacity());
        return reply;
    });
}

Task<> Routes::wait(Request& request, Response& response) {
    const RequestGuard active(requests_);
    if (!active) {
        respond(response, Status::service_unavailable);
        co_return;
    }
    if (request.get_method() != "GET") {
        response.add_header("Allow", "GET");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    const auto params = read_request(request, counts);
    if (!params || params->query.up_to) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    if (!waits_.try_acquire()) {
        respond_wire(response, config_, wire_error({Error::Overloaded, std::nullopt}));
        co_return;
    }
    const Slot waiter{waits_};
    struct WaitState {
        explicit WaitState(coro_io::ExecutorWrapper<>* executor) : timer(executor) {}
        coro_io::period_timer timer;
        bool notified = false;
    };
    const auto executor = request.get_conn()->get_executor();
    const auto state = std::make_shared<WaitState>(executor);
    const std::weak_ptr<WaitState> weak = state;
    const Subscription subscription(hub_, [weak, executor, after = params->query.after](Notice n) {
        if (n.kind != NoticeKind::Hint || n.up_to > after) {
            asio::post(executor->get_asio_executor(), [weak] {
                if (const auto waiter = weak.lock()) {
                    waiter->notified = true;
                    waiter->timer.cancel();
                }
            });
        }
    });
    const auto room = params->query.conversation;
    (void)hub_.subscribe(subscription.watch(), std::span(&room, 1));
    using Clock = std::chrono::steady_clock;
    const auto deadline = Clock::now() + 5s;
    while (!requests_.stopping()) {
        state->notified = false;
        const auto now = Clock::now();
        try {
            auto outcome = co_await coro_io::post(
                [this, params = *params, final_check = now >= deadline] {
                    return wait_for_events(store_, config_, params.token, params.generation,
                                           params.query.conversation, params.query.after,
                                           final_check);
                },
                worker_.get_executor());
            auto& reply = outcome.value();
            if (reply) {
                respond_wire(response, config_, std::move(*reply));
                co_return;
            }
        } catch (const std::exception&) {
            respond(response, Status::internal_server_error);
            co_return;
        }
        if (!state->notified && !requests_.stopping()) {
            state->timer.expires_at(std::min(deadline, now + 1s));
            co_await state->timer.async_await();
        }
    }
    respond_wire(response, config_, overloaded());
}

Task<> Routes::media_upload(Request& request, Response& response) {
    const RequestBody incoming(request);
    if (incoming.rejected()) {
        co_await reject_body_budget(request, response, config_);
        co_return;
    }
    const RequestGuard active(requests_);
    if (!active) {
        respond(response, Status::service_unavailable);
        co_return;
    }
    if (request.get_method() != "POST") {
        response.add_header("Allow", "POST");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    const auto conversation = parse_id(path_param(request, "id"));
    const auto generation = parse_id(request.get_header_value("LIM-Generation"));
    if (!conversation || *conversation == Id{} || !generation || counts.authorization > 1 ||
        counts.generation != 1) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    const std::string token(bearer_token(request.get_header_value("Authorization")));
    const std::string mime(request.get_header_value("Content-Type"));
    const std::string filename(request.get_header_value("X-LIM-Filename"));
    const auto body = request.get_body();
    co_await serve_media(request, response,
                         [this, token, generation = *generation, conversation = *conversation, mime,
                          filename, body](ByteBudget::Lease&) {
                             return upload_media_single(store_, config_, token, generation,
                                                        conversation, mime, filename, body);
                         });
}

Task<> Routes::media_init(Request& request, Response& response) {
    const RequestBody incoming(request);
    if (incoming.rejected()) {
        co_await reject_body_budget(request, response, config_);
        co_return;
    }
    const RequestGuard active(requests_);
    if (!active) {
        respond(response, Status::service_unavailable);
        co_return;
    }
    if (request.get_method() != "POST") {
        response.add_header("Allow", "POST");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    if (!media_type_is(request.get_header_value("Content-Type"), "application/json")) {
        respond(response, Status::unsupported_media_type);
        co_return;
    }
    const auto conversation = parse_id(path_param(request, "id"));
    const auto generation = parse_id(request.get_header_value("LIM-Generation"));
    if (!conversation || *conversation == Id{} || !generation || counts.authorization > 1 ||
        counts.generation != 1) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    const std::string token(bearer_token(request.get_header_value("Authorization")));
    const auto body = request.get_body();
    co_await serve_media(request, response,
                         [this, token, generation = *generation, conversation = *conversation,
                          body](ByteBudget::Lease&) {
                             return init_media_upload(store_, config_, token, generation,
                                                      conversation, body);
                         });
}

Task<> Routes::media_progress(Request& request, Response& response) {
    const RequestGuard active(requests_);
    if (!active) {
        respond_wire(response, config_, overloaded());
        co_return;
    }
    if (request.get_method() != "GET") {
        response.add_header("Allow", "GET");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    const auto conversation = parse_id(path_param(request, "id"));
    const auto media_id = parse_id(path_param(request, "media_id"));
    const auto generation = parse_id(request.get_header_value("LIM-Generation"));
    if (!conversation || *conversation == Id{} || !media_id || *media_id == Id{} || !generation ||
        counts.authorization > 1 || counts.generation != 1) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    const auto token = bearer_token(request.get_header_value("Authorization"));
    co_await serve_wire(request, response, [this, token, generation = *generation,
                                           conversation = *conversation, media_id = *media_id] {
        return media_upload_progress(store_, config_, token, generation, conversation, media_id);
    });
}

Task<> Routes::media_chunk(Request& request, Response& response) {
    const RequestBody incoming(request);
    if (incoming.rejected()) {
        co_await reject_body_budget(request, response, config_);
        co_return;
    }
    const RequestGuard active(requests_);
    if (!active) {
        respond(response, Status::service_unavailable);
        co_return;
    }
    if (request.get_method() != "PUT") {
        response.add_header("Allow", "PUT");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    const auto conversation = parse_id(path_param(request, "id"));
    const auto media_id = parse_id(path_param(request, "media_id"));
    const auto chunk_index = parse_sequence(path_param(request, "index"));
    const auto generation = parse_id(request.get_header_value("LIM-Generation"));
    if (!conversation || *conversation == Id{} || !media_id || *media_id == Id{} || !chunk_index ||
        !generation || counts.authorization > 1 || counts.generation != 1) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    const std::string token(bearer_token(request.get_header_value("Authorization")));
    const auto body = request.get_body();
    co_await serve_media(request, response,
                         [this, token, generation = *generation, conversation = *conversation,
                          media_id = *media_id, chunk_index = *chunk_index,
                          body](ByteBudget::Lease&) {
                             return upload_media_chunk(store_, config_, token, generation,
                                                       conversation, media_id, chunk_index, body);
                         });
}

Task<> Routes::media_complete(Request& request, Response& response) {
    const RequestBody incoming(request);
    if (incoming.rejected()) {
        co_await reject_body_budget(request, response, config_);
        co_return;
    }
    const RequestGuard active(requests_);
    if (!active) {
        respond(response, Status::service_unavailable);
        co_return;
    }
    if (request.get_method() != "POST") {
        response.add_header("Allow", "POST");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    if (!media_type_is(request.get_header_value("Content-Type"), "application/json")) {
        respond(response, Status::unsupported_media_type);
        co_return;
    }
    const auto conversation = parse_id(path_param(request, "id"));
    const auto media_id = parse_id(path_param(request, "media_id"));
    const auto generation = parse_id(request.get_header_value("LIM-Generation"));
    if (!conversation || *conversation == Id{} || !media_id || *media_id == Id{} || !generation ||
        counts.authorization > 1 || counts.generation != 1) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    const std::string token(bearer_token(request.get_header_value("Authorization")));
    const auto body = request.get_body();
    co_await serve_media(request, response,
                         [this, token, generation = *generation, conversation = *conversation,
                          media_id = *media_id, body](ByteBudget::Lease&) {
                             return complete_media_upload(store_, config_, token, generation,
                                                          conversation, media_id, body);
                         });
}

Task<> Routes::media_download(Request& request, Response& response) {
    const RequestGuard active(requests_);
    if (!active) {
        respond(response, Status::service_unavailable);
        co_return;
    }
    if (request.get_method() != "GET") {
        response.add_header("Allow", "GET");
        respond(response, Status::method_not_allowed);
        co_return;
    }
    const auto counts = count_headers(request);
    if (counts.transfer_encoding || counts.length > 1) {
        co_await reject_framing(request, response);
        co_return;
    }
    const auto conversation = parse_id(path_param(request, "id"));
    const auto media_id = parse_id(path_param(request, "media_id"));
    const auto generation = parse_id(request.get_header_value("LIM-Generation"));
    if (!conversation || *conversation == Id{} || !media_id || *media_id == Id{} || !generation ||
        counts.authorization > 1 || counts.generation != 1) {
        respond_wire(response, config_, wire_error({Error::InvalidArgument, std::nullopt}));
        co_return;
    }
    const std::string token(bearer_token(request.get_header_value("Authorization")));
    const std::string range(request.get_header_value("Range"));
    co_await serve_media(request, response,
                         [this, token, generation = *generation, conversation = *conversation,
                          media_id = *media_id, range](ByteBudget::Lease& buffer) {
                             return download_media(store_, config_, token, generation, conversation,
                                                   media_id, range, buffer);
                         });
}

void respond_route_error(Response& response, std::string_view message) {
    auto error = Json::object();
    error.set("code", "INTERNAL_SERVER_ERROR");
    error.set("message", message);
    auto body = Json::object();
    body.set("error", error);
    respond(response, Status::internal_server_error, body.dump());
}

void route_any(cinatra::coro_http_server& app, std::string path, auto handler) {
    using enum cinatra::http_method;
    app.set_http_handler<GET, HEAD, POST, PUT, PATCH, DEL, OPTIONS>(
        std::move(path), [handler = std::move(handler)](Request& request, Response& response) -> Task<> {
            try {
                co_await handler(request, response);
            } catch (const std::exception& error) {
                respond_route_error(response, error.what());
            } catch (...) {
                respond_route_error(response, "unknown exception");
            }
        });
}

} // namespace

int serve(const Config& config, Store& store) {
    Routes routes(config, store);
    cinatra::coro_http_server app(1, config.port, "127.0.0.1");
    app.set_max_http_body_size(kMlsRequestBytes);
    app.set_max_http_header_size(8 * 1024);
    app.set_timeout_duration(70s);
    app.set_shrink_to_fit(true);
    app.set_no_delay(true);
    app.set_http_handler<cinatra::GET>(
        "/v1/ws", [&routes](Request& req, Response& resp) -> Task<> {
            co_await routes.websocket(req, resp);
        });
    app.set_http_handler<cinatra::POST>(
        "/v1/auth/github/exchange",
        [&routes](Request& req, Response& resp) -> Task<> {
            co_await routes.github_exchange(req, resp);
        });
    const auto rest = [&](std::string path, MlsRoute route) {
        route_any(app, std::move(path), [&routes, route](Request& req, Response& resp) {
            return routes.mls(req, resp, route);
        });
    };
    const auto route = [&](std::string path, auto method) {
        route_any(app, std::move(path), [&routes, method](Request& req, Response& resp) {
            return std::invoke(method, routes, req, resp);
        });
    };
    rest("/v1/identity", MlsRoute::RegisterIdentity);
    rest("/v1/accounts/:id/identity", MlsRoute::GetIdentity);
    rest("/v1/key-packages", MlsRoute::Upload);
    rest("/v1/key-packages/claim", MlsRoute::Claim);
    rest("/v1/conversations", MlsRoute::Create);
    rest("/v1/conversations/:id/commits", MlsRoute::Commit);
    rest("/v1/conversations/:id/welcome", MlsRoute::Welcome);
    rest("/v1/sync/catalog", MlsRoute::Catalog);
    route_any(app, "/health/live", [](Request& request, Response& response) -> Task<> {
        if (request.get_method() == "GET") {
            respond(response, Status::ok, R"({"status":"live"})");
        } else {
            response.add_header("Allow", "GET");
            respond(response, Status::method_not_allowed);
        }
        co_return;
    });
    route("/health/ready", &Routes::ready);
    route("/rpc", &Routes::rpc);
#ifdef LIM_GRPC_RPC
    if (config.grpc_port) {
        const auto grpc_route = [&](std::string path, ChatMethod method) {
            route_any(app, std::move(path), [&routes, method](Request& request, Response& response) {
                return routes.grpc_web(request, response, method);
            });
        };
        grpc_route("/lim.rpc.v1.Chat/SendMessage", ChatMethod::Send);
        grpc_route("/lim.rpc.v1.Chat/ReadEvents", ChatMethod::Read);
        grpc_route("/lim.rpc.v1.Chat/ListConversations", ChatMethod::List);
    }
#endif
    route("/v1/rtc/ice-servers", &Routes::rtc_ice_servers);
    route("/v1/conversations/:id/messages", &Routes::binary_send);
    route("/v1/conversations/:id/events", &Routes::binary_read);
    route("/v1/conversations/:id/wait", &Routes::wait);
    route("/v1/conversations/:id/media", &Routes::media_upload);
    route("/v1/conversations/:id/media/:media_id", &Routes::media_download);
    route("/v1/conversations/:id/media-uploads", &Routes::media_init);
    route("/v1/conversations/:id/media-uploads/:media_id", &Routes::media_progress);
    route("/v1/conversations/:id/media-uploads/:media_id/chunks/:index", &Routes::media_chunk);
    route("/v1/conversations/:id/media-uploads/:media_id/complete", &Routes::media_complete);

    asio::io_context signals;
    asio::signal_set stop(signals, SIGINT, SIGTERM);
    stop.async_wait([&signals](std::error_code, int) { signals.stop(); });
    asio::steady_timer call_expiry(signals);
    const std::function<void(std::error_code)> expire = [&](std::error_code error) {
        if (!error) {
            routes.expire_calls();
            call_expiry.expires_after(1s);
            call_expiry.async_wait(expire);
        }
    };
    call_expiry.expires_after(1s);
    call_expiry.async_wait(expire);
    asio::steady_timer media_expiry(signals);
    const std::function<void(std::error_code)> sweep_media = [&](std::error_code error) {
        if (!error) {
            routes.expire_media_uploads();
            media_expiry.expires_after(1h);
            media_expiry.async_wait(sweep_media);
        }
    };
    media_expiry.expires_after(1h);
    media_expiry.async_wait(sweep_media);
    auto running = app.async_start();
    if (running.hasResult() && running.value()) {
        std::cerr << "lim-server: cannot bind the loopback listener\n";
        return 1;
    }
#ifdef LIM_GRPC_RPC
    routes.start_grpc();
#endif
    std::cout << "listening 127.0.0.1:" << app.port() << std::endl;
#ifdef LIM_GRPC_RPC
    if (const auto port = routes.grpc_port(); port != 0) {
        std::cout << "gRPC listening 127.0.0.1:" << port << std::endl;
    }
#endif
    signals.run();
    // Let application timers and database coroutines release their request state
    // while the HTTP I/O executor can still resume them.
    routes.stop_and_wait();
    app.stop();
    return 0;
}

} // namespace lim::server
