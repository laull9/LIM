#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <exception>
#include <expected>
#include <functional>
#include <future>
#include <iterator>
#include <limits>
#include <memory>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <variant>

#include <grpcpp/grpcpp.h>
#include <grpcpp/resource_quota.h>
#include <zlib.h>

#include "lim_rpc.grpc.pb.h"

import lim.server.grpc_transport;
import lim.server.budget;
import lim.server.config;
import lim.server.contract;
import lim.server.encoding;
import lim.server.hub;
import lim.server.json;
import lim.server.rate;
import lim.storage;

namespace lim::server {
namespace {

namespace proto = ::lim::rpc::v1;

constexpr std::size_t kRequestBytes = kMessageBytes + 1024;
constexpr std::size_t kReplyBytes = kPageBytes + 256 * 1024;
constexpr std::size_t kCompressionBytes = 4096;

struct Outcome {
    grpc::StatusCode code = grpc::StatusCode::OK;
    std::string_view name = {};
    bool retryable = false;
    std::optional<Sequence> sequence = std::nullopt;
    bool compressible = false;
};

Outcome error(Failure failure) {
    using enum grpc::StatusCode;
    const auto info = failure_info(failure.code);
    auto code = FAILED_PRECONDITION;
    switch (info.http) {
    case 400:
        code = INVALID_ARGUMENT;
        break;
    case 401:
        code = UNAUTHENTICATED;
        break;
    case 404:
        code = NOT_FOUND;
        break;
    case 410:
        code = OUT_OF_RANGE;
        break;
    case 413:
        code = RESOURCE_EXHAUSTED;
        break;
    case 503:
        code = UNAVAILABLE;
        break;
    case 500:
        code = INTERNAL;
        break;
    }
    return {code, info.name, info.retryable, failure.sequence};
}

std::optional<Id> read_id(std::string_view value) {
    Id id;
    if (value.size() != id.bytes.size()) {
        return std::nullopt;
    }
    std::ranges::copy(std::as_bytes(std::span(value)), id.bytes.begin());
    return id == Id{} ? std::nullopt : std::optional(id);
}

std::string id_bytes(Id id) {
    return {reinterpret_cast<const char*>(id.bytes.data()), id.bytes.size()};
}

bool valid_sequence(std::uint64_t value) {
    return value <= static_cast<std::uint64_t>(std::numeric_limits<Sequence>::max());
}

template <typename Request>
Result<Principal> principal_for(Store& store, const Config& config, const Request& request,
                                std::string_view token) {
    const auto generation = read_id(request.generation());
    if (!generation) {
        return std::unexpected(Failure{Error::InvalidArgument, {}});
    }
    return authenticate_device(store, config, token, *generation);
}

Result<MessageFormat> message_format(const proto::SendRequest& request) {
    const auto payload = std::string_view(request.payload());
    if (payload.size() > kMessageBytes) {
        return std::unexpected(Failure{Error::PayloadTooLarge, {}});
    }
    if (request.content() == proto::CONTENT_MLS) {
        const auto group = read_id(request.group_instance());
        if (group && request.has_epoch() && valid_sequence(request.epoch()) && !payload.empty()) {
            return MlsMessage{*group, static_cast<Sequence>(request.epoch())};
        }
    } else if (!request.has_epoch() && request.group_instance().empty() && !payload.empty()) {
        if (request.content() == proto::CONTENT_TEXT && valid_utf8(payload)) {
            return HostContent::Text;
        }
        if (request.content() == proto::CONTENT_JSON && parse_json(payload)) {
            return HostContent::Json;
        }
        if (request.content() == proto::CONTENT_BINARY) {
            return HostContent::Binary;
        }
    }
    return std::unexpected(Failure{Error::InvalidArgument, {}});
}

struct Chat {
    Store& store;
    const Config& config;
    NotificationHub& hub;
    RateLimiter& rate;

    Outcome run(std::string_view token, const proto::SendRequest& request,
                proto::SendReply& reply) {
        const auto actor = principal_for(store, config, request, token);
        if (!actor) {
            return error(actor.error());
        }
        if (!rate.take(RateClass::Write)) {
            return {grpc::StatusCode::RESOURCE_EXHAUSTED, "rate_limited", true};
        }
        const auto room = read_id(request.conversation());
        const auto key = read_id(request.client_message_id());
        const auto format = message_format(request);
        if (!room || !key || !format) {
            return error(!format ? format.error() : Failure{Error::InvalidArgument, {}});
        }
        const auto receipt = store.append(
            *actor->session, {*room, *key, *format, std::as_bytes(std::span(request.payload()))});
        if (!receipt) {
            return error(receipt.error());
        }
        if (!receipt->replayed) {
            hub.hint(*room, receipt->seq);
        }
        reply.set_generation(request.generation());
        reply.set_conversation(request.conversation());
        reply.set_sequence(receipt->seq);
        reply.set_replayed(receipt->replayed);
        return {};
    }

    Outcome run(std::string_view token, const proto::ReadRequest& request,
                proto::ReadReply& reply) {
        const auto actor = principal_for(store, config, request, token);
        if (!actor) {
            return error(actor.error());
        }
        const auto room = read_id(request.conversation());
        if (!room || !valid_sequence(request.after()) || !valid_sequence(request.up_to())) {
            return error({Error::InvalidArgument, {}});
        }
        const auto after = static_cast<Sequence>(request.after());
        const auto up_to = request.has_up_to()
                               ? std::optional(static_cast<Sequence>(request.up_to()))
                               : std::nullopt;
        const auto page = store.read(*actor->session, {*room, after, up_to});
        if (!page) {
            return error(page.error());
        }
        reply.set_generation(request.generation());
        reply.set_conversation(request.conversation());
        reply.set_up_to(page->up_to);
        bool compressible = !page->events.empty();
        for (const auto& item : page->events) {
            auto* event = reply.add_events();
            event->set_sequence(item.seq);
            event->set_sender_device(id_bytes(item.sender_device));
            event->set_sender_account(id_bytes(item.sender_account));
            event->set_client_message_id(id_bytes(item.client_message_id));
            event->set_username(item.username);
            event->set_display_name(item.display_name);
            event->set_created_at(item.created_at);
            event->set_mls_commit(item.kind == EventKind::MlsCommit);
            event->set_payload(item.payload.data(), item.payload.size());
            if (const auto* mls = std::get_if<MlsMessage>(&item.format)) {
                event->set_content(proto::CONTENT_MLS);
                event->set_group_instance(id_bytes(mls->group_instance));
                event->set_epoch(mls->epoch);
                compressible = false;
            } else {
                switch (std::get<HostContent>(item.format)) {
                case HostContent::Text:
                    event->set_content(proto::CONTENT_TEXT);
                    break;
                case HostContent::Json:
                    event->set_content(proto::CONTENT_JSON);
                    break;
                case HostContent::Binary:
                    event->set_content(proto::CONTENT_BINARY);
                    compressible = false;
                    break;
                }
            }
        }
        return {.compressible = compressible};
    }

    Outcome run(std::string_view token, const proto::ListRequest& request,
                proto::ListReply& reply) {
        const auto actor = principal_for(store, config, request, token);
        if (!actor) {
            return error(actor.error());
        }
        const auto after = read_id(request.after());
        if (!after && !request.after().empty()) {
            return error({Error::InvalidArgument, {}});
        }
        const auto page = store.list_conversations(*actor->session, after);
        if (!page) {
            return error(page.error());
        }
        reply.set_generation(request.generation());
        if (page->next_after) {
            reply.set_next_after(id_bytes(*page->next_after));
        }
        for (const auto& item : page->conversations) {
            auto* room = reply.add_conversations();
            room->set_id(id_bytes(item.id));
            room->set_after(item.after);
            room->set_last_sequence(item.last_seq);
            room->set_read_sequence(item.read_seq);
            if (item.group_instance_id) {
                room->set_group_instance(id_bytes(*item.group_instance_id));
                room->set_epoch(item.epoch);
                room->set_rekey_required(item.rekey_required);
            }
            if (item.account_scoped) {
                room->set_kind(item.kind);
                room->set_title(item.title);
                for (const auto& member : item.members) {
                    auto* account = room->add_members();
                    account->set_id(id_bytes(member.id));
                    account->set_username(member.username);
                    account->set_display_name(member.display_name);
                }
            }
        }
        return {};
    }
};

std::optional<std::string> gzip(std::string_view data) {
    z_stream stream{};
    if (deflateInit2(&stream, Z_BEST_SPEED, Z_DEFLATED, MAX_WBITS + 16, 8, Z_DEFAULT_STRATEGY) !=
        Z_OK) {
        return std::nullopt;
    }
    const std::unique_ptr<z_stream, decltype(&deflateEnd)> cleanup(&stream, deflateEnd);
    std::string output(data.size(), '\0');
    stream.next_in = const_cast<Bytef*>(reinterpret_cast<const Bytef*>(data.data()));
    stream.avail_in = static_cast<uInt>(data.size());
    stream.next_out = reinterpret_cast<Bytef*>(output.data());
    stream.avail_out = static_cast<uInt>(output.size());
    if (deflate(&stream, Z_FINISH) == Z_STREAM_END && stream.total_out + 32 < data.size()) {
        output.resize(stream.total_out);
        return output;
    }
    return std::nullopt;
}

void append_frame(std::string& output, unsigned char kind, std::string_view data) {
    output.push_back(static_cast<char>(kind));
    for (unsigned int shift : {24u, 16u, 8u, 0u}) {
        output.push_back(static_cast<char>((data.size() >> shift) & 0xff));
    }
    output.append(data);
}

GrpcWebReply web_response(Outcome result, std::string message = {}, bool accepts_gzip = false) {
    GrpcWebReply reply;
    if (result.code == grpc::StatusCode::OK) {
        if (accepts_gzip && result.compressible && message.size() >= kCompressionBytes) {
            if (auto compressed = gzip(message)) {
                message = std::move(*compressed);
                reply.gzip = true;
            }
        }
        reply.body.reserve(message.size() + 128);
        append_frame(reply.body, reply.gzip ? 1 : 0, message);
    }
    auto trailers = "grpc-status: " + std::to_string(static_cast<int>(result.code)) + "\r\n";
    if (!result.name.empty()) {
        trailers.append("lim-code: ").append(result.name).append("\r\n");
        trailers.append(result.retryable ? "lim-retryable: 1\r\n" : "lim-retryable: 0\r\n");
        if (result.sequence) {
            trailers.append("lim-sequence: ")
                .append(std::to_string(*result.sequence))
                .append("\r\n");
        }
    }
    append_frame(reply.body, 0x80, trailers);
    return reply;
}

template <typename Request, typename Reply>
GrpcWebReply web_call(Chat& chat, std::string_view token, std::string_view payload,
                      bool accepts_gzip) {
    Request request;
    if (!request.ParseFromArray(payload.data(), static_cast<int>(payload.size()))) {
        return web_response(error({Error::InvalidArgument, {}}));
    }
    Reply reply;
    auto outcome = chat.run(token, request, reply);
    if (outcome.code != grpc::StatusCode::OK) {
        return web_response(outcome);
    }
    std::string encoded;
    if (!reply.SerializeToString(&encoded) || encoded.size() > kReplyBytes) {
        return web_response(error({Error::PayloadTooLarge, {}}));
    }
    return web_response(outcome, std::move(encoded), accepts_gzip);
}

class Service final : public proto::Chat::Service {
  public:
    Service(Chat chat, ByteBudget& buffers, GrpcDispatch dispatch)
        : chat_(chat), buffers_(buffers), dispatch_(std::move(dispatch)) {}

    grpc::Status SendMessage(grpc::ServerContext* context, const proto::SendRequest* request,
                             proto::SendReply* response) override {
        return run(*context, *request, *response, kRequestBytes);
    }
    grpc::Status ReadEvents(grpc::ServerContext* context, const proto::ReadRequest* request,
                            proto::ReadReply* response) override {
        return run(*context, *request, *response, kReplyBytes * 2);
    }
    grpc::Status ListConversations(grpc::ServerContext* context, const proto::ListRequest* request,
                                   proto::ListReply* response) override {
        return run(*context, *request, *response, kReplyBytes * 2);
    }

  private:
    template <typename Request, typename Reply>
    grpc::Status run(grpc::ServerContext& context, const Request& request, Reply& reply,
                     std::size_t bytes) {
        ByteBudget::Lease budget(buffers_);
        const auto& metadata = context.client_metadata();
        const auto [first, end] = metadata.equal_range("authorization");
        std::string_view token;
        if (first != end) {
            if (std::next(first) != end) {
                return finish(context, error({Error::InvalidArgument, {}}));
            }
            const auto value = std::string_view(first->second.data(), first->second.size());
            if (value.starts_with("Bearer ")) {
                token = value.substr(7);
            }
        }
        std::promise<Outcome> result;
        auto complete = result.get_future();
        if (!dispatch_([&, token, bytes] {
                try {
                    if (context.IsCancelled()) {
                        result.set_value({grpc::StatusCode::CANCELLED, "cancelled"});
                        return;
                    }
                    if (!budget.try_reserve(bytes)) {
                        result.set_value(error({Error::Overloaded, {}}));
                        return;
                    }
                    auto outcome = chat_.run(token, request, reply);
                    const auto reply_bytes = reply.ByteSizeLong();
                    outcome.compressible = outcome.compressible && reply_bytes >= kCompressionBytes;
                    budget.release(bytes - std::min(bytes, reply_bytes * 2 + 1024));
                    result.set_value(outcome);
                } catch (const std::exception&) {
                    result.set_value({grpc::StatusCode::INTERNAL, "internal_error"});
                }
            })) {
            return finish(context, error({Error::Overloaded, {}}));
        }
        return finish(context, complete.get());
    }

    static grpc::Status finish(grpc::ServerContext& context, Outcome result) {
        if (result.compressible) {
            context.set_compression_algorithm(GRPC_COMPRESS_GZIP);
        }
        if (result.code == grpc::StatusCode::OK) {
            return grpc::Status::OK;
        }
        context.AddTrailingMetadata("lim-code", std::string(result.name));
        context.AddTrailingMetadata("lim-retryable", result.retryable ? "1" : "0");
        if (result.sequence) {
            context.AddTrailingMetadata("lim-sequence", std::to_string(*result.sequence));
        }
        return {result.code, std::string(result.name)};
    }

    Chat chat_;
    ByteBudget& buffers_;
    GrpcDispatch dispatch_;
};

} // namespace

GrpcWebReply grpc_web_error(Error reason) { return web_response(error({reason, {}})); }

GrpcWebReply grpc_web_call(Store& store, const Config& config, NotificationHub& hub,
                           RateLimiter& rate, ChatMethod method, std::string_view token,
                           std::string_view frame, bool accepts_gzip) {
    if (frame.size() < 5 || frame.front() != '\0') {
        return grpc_web_error(Error::InvalidArgument);
    }
    std::size_t size = 0;
    for (const auto byte : frame.substr(1, 4)) {
        size = (size << 8) | static_cast<unsigned char>(byte);
    }
    if (size > kRequestBytes || size != frame.size() - 5) {
        return grpc_web_error(size > kRequestBytes ? Error::PayloadTooLarge
                                                   : Error::InvalidArgument);
    }
    Chat chat{store, config, hub, rate};
    const auto payload = frame.substr(5);
    switch (method) {
    case ChatMethod::Send:
        return web_call<proto::SendRequest, proto::SendReply>(chat, token, payload, false);
    case ChatMethod::Read:
        return web_call<proto::ReadRequest, proto::ReadReply>(chat, token, payload, accepts_gzip);
    case ChatMethod::List:
        return web_call<proto::ListRequest, proto::ListReply>(chat, token, payload, false);
    }
    return grpc_web_error(Error::InvalidArgument);
}

struct NativeGrpc::State {
    State(Chat chat, ByteBudget& buffers, GrpcDispatch dispatch)
        : service(chat, buffers, std::move(dispatch)) {}

    Service service;
    int port = 0;
    std::unique_ptr<grpc::Server> server{};
};

NativeGrpc::NativeGrpc(Store& store, const Config& config, NotificationHub& hub, RateLimiter& rate,
                       ByteBudget& buffers, GrpcDispatch dispatch)
    : state_(
          std::make_unique<State>(Chat{store, config, hub, rate}, buffers, std::move(dispatch))) {
    grpc::ServerBuilder builder;
    builder.AddListeningPort("127.0.0.1:" + std::to_string(config.grpc_port.value()),
                             grpc::InsecureServerCredentials(), &state_->port);
    builder.SetMaxReceiveMessageSize(static_cast<int>(kRequestBytes));
    builder.SetMaxSendMessageSize(static_cast<int>(kReplyBytes));
    builder.SetSyncServerOption(grpc::ServerBuilder::MAX_POLLERS, 2);
    grpc::ResourceQuota quota;
    quota.SetMaxThreads(6);
    builder.SetResourceQuota(quota);
    builder.RegisterService(&state_->service);
    state_->server = builder.BuildAndStart();
    if (!state_->server || state_->port == 0) {
        throw std::runtime_error("cannot bind the gRPC loopback listener");
    }
}

NativeGrpc::~NativeGrpc() {
    state_->server->Shutdown(std::chrono::system_clock::now() + std::chrono::seconds(2));
}

int NativeGrpc::port() const { return state_->port; }

} // namespace lim::server
