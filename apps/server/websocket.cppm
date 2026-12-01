module;
#include <algorithm>
#include <array>
#include <chrono>
#include <cstddef>
#include <deque>
#include <exception>
#include <expected>
#include <memory>
#include <mutex>
#include <optional>
#include <semaphore>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

#include "cinatra.hpp"
#include <openssl/evp.h>
#include <asio/system_timer.hpp>
#include <asio/thread_pool.hpp>

export module lim.server.websocket;
import lim.server.encoding;
import lim.server.json;
import lim.server.auth;
import lim.server.budget;
import lim.server.config;
import lim.server.contract;
import lim.server.hub;
import lim.storage;

export namespace lim::server {

Task<> websocket_session(Request& request, Response& response,
                               const Config& config, Store& store, NotificationHub& hub,
                               asio::thread_pool& worker, std::counting_semaphore<8>& slots,
                               ByteBudget& queue_budget, ByteBudget& input_budget);

} // namespace lim::server

namespace lim::server {
namespace {

using namespace std::chrono_literals;
using Connection = cinatra::coro_http_connection;
using Opcode = cinatra::opcode;

constexpr std::size_t kMaxFrames = 32;
constexpr std::size_t kMaxQueueBytes = kCallFrameBytes + 10;
constexpr std::size_t kMaxCommandBytes = 8 * 1024;

std::string_view trim(std::string_view term) {
    const auto first = term.find_first_not_of(" \t");
    if (first == term.npos) {
        return {};
    }
    return term.substr(first, term.find_last_not_of(" \t") - first + 1);
}

bool has_token(std::string_view list, std::string_view token, bool ignore_case = false) {
    do {
        const auto end = list.find(',');
        const auto part = trim(list.substr(0, end));
        const auto lower = [](char c) { return c >= 'A' && c <= 'Z' ? c + 'a' - 'A' : c; };
        if (ignore_case ? std::ranges::equal(part, token,
                                             [&](char c, char d) { return lower(c) == lower(d); })
                        : part == token) {
            return true;
        }
        if (end == list.npos) {
            return false;
        }
        list.remove_prefix(end + 1);
    } while (!list.empty());
    return false;
}

bool allowed_origin(const Config& config, std::string_view origin) {
    if (origin.empty() ||
        std::ranges::find(config.allowed_origins, origin) != config.allowed_origins.end()) {
        return true;
    }
    const auto scheme = origin.find("://");
    if (scheme == origin.npos ||
        (origin.substr(0, scheme) != "http" && origin.substr(0, scheme) != "https")) {
        return false;
    }
    origin.remove_prefix(scheme + 3);
    const auto colon = origin.find(':');
    const auto host = origin.substr(0, colon);
    if (host != "127.0.0.1" && host != "localhost") {
        return false;
    }
    if (colon == origin.npos) {
        return true;
    }
    const auto port = parse_sequence(origin.substr(colon + 1));
    return port && *port > 0 && *port <= 65535;
}

std::optional<std::string> handshake_key(std::string_view key) {
    if (key.size() != 24) {
        return std::nullopt;
    }
    const auto raw = base64_decode(key, 16);
    if (!raw || raw->size() != 16) {
        return std::nullopt;
    }
    const std::string transcript = std::string(key) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    std::array<unsigned char, 20> digest{};
    unsigned int size = 0;
    if (EVP_Digest(transcript.data(), transcript.size(), digest.data(), &size, EVP_sha1(),
                   nullptr) != 1 ||
        size != digest.size()) {
        return std::nullopt;
    }
    return base64_encode(
        std::string_view(reinterpret_cast<const char*>(digest.data()), digest.size()));
}

Json envelope(std::string_view type) {
    auto doc = Json::object();
    doc.set("v", 1);
    doc.set("type", std::string(type));
    return doc;
}

std::string error_frame(std::string_view code, bool retryable = false,
                        std::optional<Id> call_id = {}) {
    auto doc = envelope("error");
    doc.set("code", std::string(code));
    doc.set("retryable", retryable);
    if (call_id && *call_id != Id{}) {
        doc.set("call_id", encode_id(*call_id));
    }
    return doc.dump();
}

std::string field(const Json& doc, const char* name) {
    if (doc.is_object() && doc.contains(name) && doc[name].is_string()) {
        return doc[name].as_string();
    }
    return {};
}

std::optional<CallAction> call_action(std::string_view type) {
    if (type == "call.ringing") {
        return CallAction::Ringing;
    }
    if (type == "call.accept") {
        return CallAction::Accept;
    }
    if (type == "call.reject") {
        return CallAction::Reject;
    }
    if (type == "call.ice") {
        return CallAction::Ice;
    }
    if (type == "call.restart_request") {
        return CallAction::RestartRequest;
    }
    if (type == "call.restart_offer") {
        return CallAction::RestartOffer;
    }
    if (type == "call.restart_answer") {
        return CallAction::RestartAnswer;
    }
    if (type == "call.hangup") {
        return CallAction::Hangup;
    }
    return std::nullopt;
}

std::optional<Json> ice_candidate(const Json& doc) {
    if (!doc.contains("candidate") || !doc["candidate"].is_object()) {
        return std::nullopt;
    }
    const auto source = doc["candidate"];
    auto candidate = Json::object();
    const auto address = field(source, "candidate");
    if (address.empty()) {
        return std::nullopt;
    }
    candidate.set("candidate", address);
    for (const auto* name : {"sdpMid", "usernameFragment"}) {
        if (source.contains(name)) {
            const auto value = source[name];
            if (!value.is_null() && !value.is_string()) {
                return std::nullopt;
            }
            candidate.set(name, value);
        }
    }
    std::optional<Sequence> index;
    if (source.contains("sdpMLineIndex")) {
        const auto value = source["sdpMLineIndex"];
        if (!value.is_null()) {
            index = json_integer(value);
            if (!index || *index > 65535) {
                return std::nullopt;
            }
        }
        candidate.set("sdpMLineIndex", value);
    }
    if ((!source.contains("sdpMid") || source["sdpMid"].is_null()) && !index) {
        return std::nullopt;
    }
    return candidate;
}

bool populate_call(Json& relay, const Json& doc, CallAction action, Id device) {
    switch (action) {
    case CallAction::Ringing:
        relay.set("device_id", encode_id(device));
        return true;
    case CallAction::Accept: {
        const auto sdp = field(doc, "sdp");
        if (sdp.empty()) {
            return false;
        }
        relay.set("device_id", encode_id(device));
        relay.set("sdp", sdp);
        return true;
    }
    case CallAction::Reject:
    case CallAction::Hangup: {
        const auto reason = field(doc, "reason");
        const bool valid = action == CallAction::Reject
                               ? (reason == "declined" || reason == "busy")
                               : (reason == "normal" || reason == "cancel" || reason == "timeout" ||
                                  reason == "failed");
        if (valid) {
            relay.set("reason", reason);
        }
        return valid;
    }
    case CallAction::Ice:
        if (auto candidate = ice_candidate(doc)) {
            relay.set("candidate", *candidate);
            return true;
        }
        return false;
    case CallAction::RestartRequest:
        return true;
    case CallAction::RestartOffer:
    case CallAction::RestartAnswer: {
        const auto sdp = field(doc, "sdp");
        const auto id = parse_id(field(doc, "restart_id"));
        if (sdp.empty() || !id || *id == Id{}) {
            return false;
        }
        relay.set("sdp", sdp);
        relay.set("restart_id", encode_id(*id));
        return true;
    }
    }
    return false;
}

bool populate_invite(Json& relay, const Json& doc, const Session& session) {
    const auto sdp = field(doc, "sdp");
    if (field(doc, "media") != "audio" || sdp.empty()) {
        return false;
    }
    if (doc.contains("mls_epoch")) {
        const auto epoch = field(doc, "mls_epoch");
        if (!parse_sequence(epoch)) {
            return false;
        }
        relay.set("mls_epoch", epoch);
    }
    relay.set("media", "audio");
    relay.set("sdp", sdp);
    relay.set("from_account", encode_id(session.account));
    relay.set("from_device", encode_id(session.device));
    return true;
}

struct DbAdmission {
    std::counting_semaphore<8>& slots;
    ~DbAdmission() { slots.release(); }
};

struct Frame {
    Opcode opcode;
    bool finished = true;
    std::string payload{};
    unsigned int close_status = 0;
};

Task<std::optional<Frame>> read_frame(Connection& connection, std::size_t limit,
                                            ByteBudget::Lease& input) {
    // Cinatra's reader writes control replies itself. Parse bounded frames here so
    // pong, close and application notices always share the single writer.
    constexpr auto invalid = static_cast<Opcode>(0xff);
    std::array<unsigned char, 2> header{};
    if ((co_await connection.async_read(asio::buffer(header), header.size())).first) {
        co_return std::nullopt;
    }
    const auto code = static_cast<Opcode>(header[0] & 0x0f);
    const bool final = (header[0] & 0x80) != 0;
    const bool control = (header[0] & 0x08) != 0;
    if ((header[0] & 0x70) != 0 || (header[1] & 0x80) == 0 ||
        (code != Opcode::text && code != static_cast<Opcode>(0) && code != Opcode::close &&
         code != Opcode::ping && code != Opcode::pong)) {
        co_return Frame{invalid};
    }
    std::size_t length = header[1] & 0x7f;
    if (control && (!final || length > 125)) {
        co_return Frame{invalid};
    }
    if (length == 127) {
        co_return Frame{invalid, true, {}, 1009};
    }
    if (length == 126) {
        if ((co_await connection.async_read(asio::buffer(header), header.size())).first) {
            co_return std::nullopt;
        }
        length = (static_cast<std::size_t>(header[0]) << 8) | header[1];
        if (length < 126) {
            co_return Frame{invalid};
        }
        if (length > limit) {
            co_return Frame{invalid, true, {}, 1009};
        }
    }
    std::array<unsigned char, 4> mask{};
    if ((co_await connection.async_read(asio::buffer(mask), mask.size())).first) {
        co_return std::nullopt;
    }
    if (!control && !input.try_reserve(length)) {
        co_return Frame{invalid, true, {}, 1013};
    }
    Frame frame{code, final, std::string(length, '\0')};
    if (length > 0 && (co_await connection.async_read(asio::buffer(frame.payload), length)).first) {
        co_return std::nullopt;
    }
    for (std::size_t index = 0; index < frame.payload.size(); ++index) {
        frame.payload[index] ^= static_cast<char>(mask[index % mask.size()]);
    }
    co_return frame;
}

std::string close_payload(unsigned int code) {
    return {static_cast<char>(code >> 8), static_cast<char>(code & 0xff)};
}

class SocketSession : public std::enable_shared_from_this<SocketSession> {
  public:
    SocketSession(Connection& connection, const Config& config, Store& store, NotificationHub& hub,
                  asio::thread_pool& worker, std::counting_semaphore<8>& slots,
                  ByteBudget& queue_budget, ByteBudget& input_budget)
        : connection_(connection), config_(config), store_(store), hub_(hub), worker_(worker),
          slots_(slots), executor_(connection.get_executor()->get_asio_executor()),
          wake_(executor_), done_(executor_), idle_(executor_), access_deadline_(executor_),
          write_deadline_(executor_), budget_(queue_budget), input_budget_(input_budget) {}

    Task<> run(std::string nonce) {
        const auto weak = weak_from_this();
        const Subscription subscription(hub_, [weak](Notice notice) {
            if (const auto self = weak.lock()) {
                self->notice(notice);
            }
        });
        watch_ = subscription.watch();
        auto challenge = envelope("session.challenge");
        challenge.set("nonce", nonce);
        challenge.set("expires_in", 5);
        enqueue(challenge.dump());
        writer().via(connection_.get_executor()).start([self = shared_from_this()](auto&&) {
            self->connection_.close();
            self->writer_done_ = true;
            self->done_.cancel();
        });

        reset_idle(5s, true);
        try {
            co_await reader();
        } catch (const std::exception&) {
            close_with(1011);
        }
        idle_.cancel();
        access_deadline_.cancel();
        if (!writer_done_) {
            done_.expires_at(std::chrono::steady_clock::time_point::max());
            co_await done_.async_await();
        }
    }

  private:
    struct Outgoing {
        std::string text;
        Opcode opcode;
        std::optional<Id> room;
        Sequence up_to;
    };

    static std::size_t cost(const Outgoing& frame) { return frame.text.size() + 10; }

    void wake_writer() {
        asio::post(executor_, [weak = weak_from_this()] {
            if (const auto self = weak.lock()) {
                self->wake_.cancel();
            }
        });
    }

    void clear_queue() {
        for (const auto& frame : queue_) {
            const auto size = cost(frame);
            budget_.release(size);
            queued_bytes_ -= size;
            --queued_frames_;
        }
        queue_.clear();
    }

    void close_locked(unsigned int code, bool discard = true) {
        if (!close_code_) {
            close_code_ = code;
            if (discard) {
                clear_queue();
            }
            wake_writer();
        }
    }

    void close_with(unsigned int code, bool discard = true) {
        const std::lock_guard lock(mutex_);
        close_locked(code, discard);
    }

    void enqueue(std::string text, Opcode opcode = Opcode::text, std::optional<Id> room = {},
                 Sequence seq = 0, bool catalog = false) {
        const std::lock_guard lock(mutex_);
        enqueue_locked(std::move(text), opcode, room, seq, catalog);
    }

    void enqueue_locked(std::string text, Opcode opcode = Opcode::text, std::optional<Id> room = {},
                        Sequence seq = 0, bool catalog = false) {
        if (close_code_) {
            return;
        }
        if (catalog && catalog_pending_) {
            return;
        }
        if (room) {
            const auto found = std::ranges::find(queue_, room, &Outgoing::room);
            if (found != queue_.end()) {
                if (found->up_to >= seq) {
                    return;
                }
                const auto size = cost(*found);
                budget_.release(size);
                queued_bytes_ -= size;
                --queued_frames_;
                queue_.erase(found);
            }
        }
        Outgoing frame{std::move(text), opcode, room, catalog ? -1 : seq};
        const auto size = cost(frame);
        if (queued_frames_ == kMaxFrames || size > kMaxQueueBytes - queued_bytes_ ||
            !budget_.try_reserve(size)) {
            close_locked(1013);
            return;
        }
        if (queue_.empty()) {
            wake_writer();
        }
        ++queued_frames_;
        queued_bytes_ += size;
        catalog_pending_ |= catalog;
        queue_.push_back(std::move(frame));
    }

    void notice(Notice notice) {
        if (notice.kind == NoticeKind::Signal) {
            enqueue(std::string(notice.signal));
            return;
        }
        if (notice.kind == NoticeKind::Close) {
            close_with(1001);
            return;
        }
        if (notice.kind == NoticeKind::Recheck) {
            const std::lock_guard lock(mutex_);
            const auto found =
                std::ranges::find(queue_, std::optional(notice.conversation), &Outgoing::room);
            if (found != queue_.end()) {
                const auto size = cost(*found);
                budget_.release(size);
                queued_bytes_ -= size;
                --queued_frames_;
                queue_.erase(found);
            }
            return;
        }
        const bool catalog = notice.kind == NoticeKind::Catalog;
        auto doc = envelope(catalog ? "catalog.changed" : "sync.hint");
        doc.set("recovery_generation", encode_id(config_.generation));
        if (!catalog) {
            doc.set("conversation_id", encode_id(notice.conversation));
            doc.set("up_to", std::to_string(notice.up_to));
        }
        enqueue(doc.dump(), Opcode::text,
                catalog ? std::nullopt : std::optional(notice.conversation), notice.up_to, catalog);
    }

    Task<std::error_code> write(std::string_view text, Opcode opcode) {
        write_deadline_.expires_after(2s);
        write_deadline_.async_wait([weak = weak_from_this()](const std::error_code& error) {
            if (!error) {
                if (const auto self = weak.lock()) {
                    self->connection_.close();
                }
            }
        });
        const auto result = co_await connection_.write_websocket(text, opcode);
        write_deadline_.cancel();
        co_return result;
    }

    Task<> writer() {
        while (true) {
            std::optional<Outgoing> frame;
            std::optional<unsigned int> close;
            {
                const std::lock_guard lock(mutex_);
                if (!queue_.empty()) {
                    frame.emplace(std::move(queue_.front()));
                    queue_.pop_front();
                    if (frame->up_to == -1) {
                        catalog_pending_ = false;
                    }
                } else {
                    close = close_code_;
                }
            }
            if (frame) {
                const auto result = co_await write(frame->text, frame->opcode);
                {
                    const std::lock_guard lock(mutex_);
                    const auto size = cost(*frame);
                    budget_.release(size);
                    queued_bytes_ -= size;
                    --queued_frames_;
                }
                if (result) {
                    co_return;
                }
            } else if (close) {
                if (*close != 0) {
                    const auto payload = close_payload(*close);
                    (void)co_await write(payload, Opcode::close);
                }
                co_return;
            } else {
                wake_.expires_at(std::chrono::steady_clock::time_point::max());
                co_await wake_.async_await();
            }
        }
    }

    void reset_idle(std::chrono::seconds timeout, bool authenticating = false) {
        idle_.expires_after(timeout);
        idle_.async_wait([weak = weak_from_this(), authenticating](const std::error_code& error) {
            if (!error) {
                if (const auto self = weak.lock()) {
                    if (authenticating) {
                        self->auth_failure(Error::Unauthenticated);
                    } else {
                        self->close_with(1001);
                    }
                }
            }
        });
    }

    void auth_failure(Error code) {
        const auto detail = failure_info(code);
        const auto name =
            detail.retryable || code == Error::RecoveryRequired || code == Error::DeviceRevoked
                ? detail.name
                : "unauthenticated";
        const std::lock_guard lock(mutex_);
        enqueue_locked(error_frame(name, detail.retryable));
        close_locked(detail.retryable ? 1013 : 1008, false);
    }

    bool access_expired() const { return access_expires_ && current_time() >= *access_expires_; }

    void expire_access_at_deadline() {
        if (!access_expires_) {
            return;
        }
        access_deadline_.expires_at(
            std::chrono::sys_seconds(std::chrono::seconds(*access_expires_)));
        access_deadline_.async_wait([weak = weak_from_this()](const std::error_code& error) {
            if (const auto self = weak.lock(); !error && self && self->access_expired()) {
                self->auth_failure(Error::Unauthenticated);
            }
        });
    }

    Task<bool> authenticate(const Json& doc) {
        const auto generation = parse_id(field(doc, "generation"));
        const auto token = field(doc, "token");
        if (field(doc, "type") != "session.authenticate" || token.empty() || !generation) {
            auth_failure(Error::Unauthenticated);
            co_return false;
        }
        if (!slots_.try_acquire()) {
            auth_failure(Error::Overloaded);
            co_return false;
        }
        const DbAdmission admission{slots_};
        const auto outcome = co_await coro_io::post(
            [this, &token, generation = *generation] {
                auto result = authenticate_device(store_, config_, token, generation);
                if (result && result->access_expires && current_time() >= *result->access_expires) {
                    return Result<Principal>(std::unexpected(Failure{Error::Unauthenticated, {}}));
                }
                if (result) {
                    hub_.identify(watch_, *result->session, result->login);
                    auto ready = envelope("session.ready");
                    ready.set("recovery_generation", encode_id(generation));
                    ready.set("account", encode_id(result->session->account));
                    ready.set("device", encode_id(result->session->device));
                    enqueue(ready.dump());
                }
                return result;
            },
            worker_.get_executor());
        const auto& result = outcome.value();
        if (!result) {
            auth_failure(result.error().code);
            co_return false;
        }
        principal_ = *result->session;
        access_expires_ = result->access_expires;
        expire_access_at_deadline();
        reset_idle(60s);
        co_return true;
    }

    bool take_call_token() {
        const auto now = std::chrono::steady_clock::now();
        const auto elapsed = std::chrono::duration<double>(now - last_call_frame_).count();
        last_call_frame_ = now;
        call_tokens_ = std::min(kCallBurst, call_tokens_ + elapsed * kCallBurst);
        if (call_tokens_ < 1) {
            return false;
        }
        call_tokens_ -= 1;
        return true;
    }

    void handle_call(CallKey key, std::optional<CallAction> action, std::optional<Id> target,
                     std::string_view frame, bool resume, std::optional<Id> resume_token) {
        if (access_expired()) {
            auth_failure(Error::Unauthenticated);
            return;
        }
        if (resume) {
            if (const auto caller = hub_.call_resume_actor(watch_, key, *resume_token)) {
                const auto peer = store_.can_call_conversation(*caller, key.conversation);
                if (peer && hub_.resume_call(watch_, key, *resume_token, *peer)) {
                    return;
                }
                if (!peer && failure_info(peer.error().code).retryable) {
                    const auto failure = failure_info(peer.error().code);
                    enqueue(error_frame(failure.name, true, key.id));
                    return;
                }
            }
            enqueue(error_frame("not_found_or_forbidden", false, key.id));
            return;
        }
        if (!action) {
            auto peer = store_.can_call_conversation(*principal_, key.conversation);
            if (peer) {
                hub_.invite(watch_, key, std::move(*peer), frame, resume_token);
            } else if (peer.error().code == Error::NotFoundOrForbidden) {
                // Blocks and call policy share one detail so a block stays indistinguishable.
                auto rejected = call_frame(key, "call.reject");
                rejected.set("reason", "declined");
                rejected.set("detail", "restricted");
                enqueue(rejected.dump());
            } else {
                const auto detail = failure_info(peer.error().code);
                enqueue(error_frame(detail.name, detail.retryable, key.id));
            }
            return;
        }
        // Reject unrelated connections and wrong targets before doing database work.
        const auto accounts = hub_.call_accounts(watch_, key, *action, target);
        if (!accounts) {
            enqueue(error_frame("not_found_or_forbidden", false, key.id));
            return;
        }
        const auto& [caller, callee] = *accounts;
        const auto peer = store_.can_call_conversation(caller, key.conversation);
        if (!peer) {
            const auto detail = failure_info(peer.error().code);
            if (!detail.retryable) {
                hub_.fail_call(watch_, key, *action);
            }
            enqueue(error_frame(detail.name, detail.retryable, key.id));
            return;
        }
        if (peer->account != callee ||
            !hub_.relay_call(watch_, key, *action, target, *peer, frame, resume_token)) {
            enqueue(error_frame("not_found_or_forbidden", false, key.id));
        }
    }

    Task<> call_command(const Json& doc, std::string_view type) {
        const auto id = parse_id(field(doc, "call_id"));
        if (!take_call_token()) {
            enqueue(error_frame("rate_limited", true, id));
            co_return;
        }
        const auto room = parse_id(field(doc, "conversation_id"));
        const auto action = call_action(type);
        const bool resume = type == "call.resume";
        if (!id || *id == Id{} || !room || *room == Id{} || (!action && type != "call.invite" && !resume)) {
            enqueue(error_frame("invalid_argument", false, id));
            co_return;
        }
        std::optional<Id> resume_token;
        if (resume || doc.contains("resume_token")) {
            resume_token = parse_id(field(doc, "resume_token"));
            if (!resume_token || *resume_token == Id{} ||
                (!resume && type != "call.invite" && action != CallAction::Accept)) {
                enqueue(error_frame("invalid_argument", false, id));
                co_return;
            }
        }
        std::optional<Id> target;
        if (doc.contains("target_device")) {
            target = parse_id(field(doc, "target_device"));
            if (!action || !target || *target == Id{}) {
                enqueue(error_frame("invalid_argument", false, id));
                co_return;
            }
        }
        const CallKey key{*id, *room};
        auto relay = call_frame(key, type);
        const bool valid = resume || (action ? populate_call(relay, doc, *action, principal_->device)
                                            : populate_invite(relay, doc, *principal_));
        if (!valid) {
            enqueue(error_frame("invalid_argument", false, id));
            co_return;
        }
        const auto frame = relay.dump();
        if (frame.size() > kCallFrameBytes) {
            enqueue(error_frame("payload_too_large", false, id));
            co_return;
        }
        if (!slots_.try_acquire()) {
            enqueue(error_frame("overloaded", true, id));
            co_return;
        }
        const DbAdmission admission{slots_};
        try {
            auto result = co_await coro_io::post(
                [this, key, action, target, &frame, resume, resume_token] {
                    handle_call(key, action, target, frame, resume, resume_token);
                },
                worker_.get_executor());
            result.value();
        } catch (const std::exception&) {
            enqueue(error_frame("temporarily_unavailable", true, id));
        }
    }

    Task<> command(const Json& doc, std::string_view type) {
        if (type.starts_with("call.")) {
            co_await call_command(doc, type);
            co_return;
        }
        if (type == "ping") {
            enqueue(envelope("pong").dump());
            co_return;
        }
        if ((type != "subscribe" && type != "unsubscribe") || !doc.contains("conversations") ||
            !doc["conversations"].is_array()) {
            enqueue(error_frame("invalid_argument"));
            co_return;
        }
        const auto array = doc["conversations"];
        if (array.size() > NotificationHub::kSubscriptions) {
            enqueue(error_frame("subscription_limit"));
            co_return;
        }
        std::vector<Id> rooms;
        for (const auto& item : array.elements()) {
            const auto room = item.is_string() ? parse_id(item.as_string()) : std::nullopt;
            if (!room || *room == Id{}) {
                enqueue(error_frame("invalid_argument"));
                co_return;
            }
            if (std::ranges::find(rooms, *room) == rooms.end()) {
                rooms.push_back(*room);
            }
        }
        if (type == "unsubscribe") {
            hub_.unsubscribe(watch_, rooms);
            for (const auto& room : rooms) {
                notice({NoticeKind::Recheck, room});
            }
            co_return;
        }
        if (!slots_.try_acquire()) {
            enqueue(error_frame("overloaded", true));
            co_return;
        }
        const DbAdmission admission{slots_};
        auto result = co_await coro_io::post(
            [this, &rooms] {
                if (access_expired()) {
                    auth_failure(Error::Unauthenticated);
                    return;
                }
                const auto allowed = store_.authorized_conversations(*principal_, rooms);
                if (!allowed) {
                    const auto detail = failure_info(allowed.error().code);
                    enqueue(error_frame(detail.name, detail.retryable));
                    return;
                }
                if (!hub_.subscribe(watch_, *allowed)) {
                    enqueue(error_frame("subscription_limit"));
                    return;
                }
                auto reply = envelope("subscribed");
                auto entries = Json::array();
                for (const auto& room : *allowed) {
                    entries.push_back(encode_id(room));
                }
                reply.set("conversations", entries);
                enqueue(reply.dump());
            },
            worker_.get_executor());
        result.value();
    }

    Task<> reader() {
        ByteBudget::Lease input(input_budget_);
        std::optional<std::string> fragmented;
        unsigned int auth_frames = 0;
        while (auto frame = co_await read_frame(
                   connection_, principal_ ? kCallFrameBytes : kMaxCommandBytes, input)) {
            if (access_expired()) {
                auth_failure(Error::Unauthenticated);
                co_return;
            }
            if (frame->close_status != 0) {
                close_with(frame->close_status);
                co_return;
            }
            if (!principal_ && ++auth_frames > 2) {
                auth_failure(Error::Unauthenticated);
                co_return;
            }
            if (principal_) {
                reset_idle(60s);
            }
            if (frame->opcode == Opcode::close) {
                close_with(frame->payload.size() == 1 ? 1002 : 1000);
                co_return;
            }
            if (frame->opcode == Opcode::ping) {
                enqueue(frame->payload, Opcode::pong);
                continue;
            }
            if (frame->opcode == Opcode::pong) {
                continue;
            }
            const bool continuation = frame->opcode == static_cast<Opcode>(0);
            if ((frame->opcode != Opcode::text && !continuation) ||
                continuation != fragmented.has_value()) {
                close_with(1002);
                co_return;
            }
            const auto limit = principal_ ? kCallFrameBytes : kMaxCommandBytes;
            if (continuation) {
                if (frame->payload.size() > limit - fragmented->size()) {
                    close_with(1009);
                    co_return;
                }
                *fragmented += frame->payload;
                std::string{}.swap(frame->payload);
            } else {
                fragmented.emplace(std::move(frame->payload));
            }
            if (!frame->finished) {
                continue;
            }
            const auto size = fragmented->size();
            const auto doc = parse_json(*fragmented);
            fragmented.reset();
            if (!doc || !doc->is_object() || !doc->contains("v") ||
                json_integer((*doc)["v"]) != 1) {
                if (!principal_) {
                    auth_failure(Error::Unauthenticated);
                    co_return;
                }
                const auto id = doc && field(*doc, "type").starts_with("call.")
                                    ? parse_id(field(*doc, "call_id"))
                                    : std::nullopt;
                enqueue(error_frame("invalid_argument", false, id));
            } else if (principal_) {
                const auto type = field(*doc, "type");
                if (size > kMaxCommandBytes && !type.starts_with("call.")) {
                    close_with(1009);
                    co_return;
                }
                co_await command(*doc, type);
            } else if (!(co_await authenticate(*doc))) {
                co_return;
            }
            input.release(size);
        }
        close_with(0);
    }

    Connection& connection_;
    const Config& config_;
    Store& store_;
    NotificationHub& hub_;
    asio::thread_pool& worker_;
    std::counting_semaphore<8>& slots_;
    asio::any_io_executor executor_;
    coro_io::period_timer wake_;
    coro_io::period_timer done_;
    asio::steady_timer idle_;
    asio::system_timer access_deadline_;
    asio::steady_timer write_deadline_;
    std::mutex mutex_;
    ByteBudget::Lease budget_;
    ByteBudget& input_budget_;
    std::deque<Outgoing> queue_;
    std::size_t queued_bytes_ = 0;
    std::size_t queued_frames_ = 0;
    bool catalog_pending_ = false;
    std::optional<unsigned int> close_code_;
    NotificationHub::Watch watch_{};
    std::optional<Session> principal_;
    std::optional<Sequence> access_expires_;
    bool writer_done_ = false;
    static constexpr double kCallBurst = 64;
    double call_tokens_ = kCallBurst;
    std::chrono::steady_clock::time_point last_call_frame_ = std::chrono::steady_clock::now();
};

} // namespace

Task<> websocket_session(Request& request, Response& response,
                               const Config& config, Store& store, NotificationHub& hub,
                               asio::thread_pool& worker, std::counting_semaphore<8>& slots,
                               ByteBudget& queue_budget, ByteBudget& input_budget) {
    if (!allowed_origin(config, request.get_header_value("Origin"))) {
        response.set_status_and_content(Status::forbidden, "");
        co_return;
    }
    const auto accept = handshake_key(request.get_header_value("Sec-WebSocket-Key"));
    if (!accept || !request.get_body().empty() ||
        request.get_header_value("Sec-WebSocket-Version") != "13" ||
        !has_token(request.get_header_value("Connection"), "upgrade", true) ||
        !has_token(request.get_header_value("Upgrade"), "websocket", true) ||
        !has_token(request.get_header_value("Sec-WebSocket-Protocol"), "lim.v1")) {
        response.set_status_and_content(Status::bad_request, "");
        co_return;
    }
    auto nonce = random_token();
    if (!nonce) {
        response.set_status_and_content(Status::internal_server_error, "");
        co_return;
    }
    const std::string handshake =
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: lim.v1\r\n"
        "Sec-WebSocket-Accept: " +
        *accept + "\r\n\r\n";
    response.set_delay(true);
    auto& connection = *request.get_conn();
    // Keep the kernel send queue small enough for the application to observe backpressure.
    std::error_code socket_error;
    connection.tcp_socket().set_option(asio::socket_base::send_buffer_size(16 * 1024),
                                       socket_error);
    if (!(co_await connection.async_write(asio::buffer(handshake))).first) {
        const auto session = std::make_shared<SocketSession>(connection, config, store, hub, worker,
                                                             slots, queue_budget, input_budget);
        co_await session->run(std::move(*nonce));
    }
    connection.close();
}

} // namespace lim::server
