module;
#include <cstddef>
#include <cstdint>
#include <expected>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <variant>


export module lim.server.binary;
import lim.server.encoding;
import lim.server.json;
import lim.frame;
import lim.server.config;
import lim.server.contract;
import lim.server.hub;
import lim.server.rate;
import lim.storage;

export namespace lim::server {

inline constexpr std::string_view kRecordType = "application/vnd.lim.record";
inline constexpr std::string_view kEventsType = "application/vnd.lim.events";

struct WireReply {
    int status;
    std::string body;
    std::string_view type = "application/json";
    std::optional<Sequence> up_to = std::nullopt;
};

[[nodiscard]] WireReply wire_error(Failure failure, std::string_view request_id = {});
[[nodiscard]] WireReply wire_rate_limited(std::string_view request_id = {});
[[nodiscard]] WireReply append_record(Store& store, const Config& config, std::string_view token,
                                      Id conversation, std::optional<Id> header_generation,
                                      std::string_view body, NotificationHub& hub,
                                      RateLimiter& rate);
[[nodiscard]] WireReply read_records(Store& store, const Config& config, std::string_view token,
                                     Id generation, const Read& query);
[[nodiscard]] std::optional<WireReply> wait_for_events(Store& store, const Config& config,
                                                       std::string_view token, Id generation,
                                                       Id conversation, Sequence after,
                                                       bool final_check);

} // namespace lim::server

namespace lim::server {
namespace {

WireReply error(Error code, std::string_view request_id = {}) {
    return wire_error(Failure{code, std::nullopt}, request_id);
}

Result<Session> session_for(Store& store, const Config& config, std::string_view token,
                            Id generation) {
    const auto principal = authenticate_device(store, config, token, generation);
    if (!principal) {
        return std::unexpected(principal.error());
    }
    return *principal->session;
}

std::string get_text(const Json& header, const char* key) {
    if (header.contains(key)) {
        const auto field = header[key];
        if (field.is_string()) {
            return field.as_string();
        }
    }
    return {};
}

std::string_view text_view(std::span<const std::byte> value) {
    if (value.empty()) {
        return {};
    }
    return {reinterpret_cast<const char*>(value.data()), value.size()};
}

void append_size(std::string& out, std::uint32_t size) {
    for (unsigned int shift : {24u, 16u, 8u, 0u}) {
        out.push_back(static_cast<char>((size >> shift) & 0xff));
    }
}

Json event_header(const Event& event, Id conversation, Id generation) {
    auto header = Json::object();
    header.set("v", 1);
    header.set("type", event.kind == EventKind::MlsCommit ? "event.mls_commit" : "event.message");
    header.set("recovery_generation", encode_id(generation));
    header.set("conversation_id", encode_id(conversation));
    header.set("conversation_seq", std::to_string(event.seq));
    header.set("device_id", encode_id(event.sender_device));
    header.set("account_id", encode_id(event.sender_account));
    header.set("client_message_id", encode_id(event.client_message_id));
    header.set("username", event.username);
    header.set("display_name", event.display_name);
    header.set("created_at", event.created_at);
    header.set("profile", "host");
    header.set("content_type", std::string(content_type(event.format)));
    if (const auto* mls = std::get_if<MlsMessage>(&event.format)) {
        header.set("profile", "mls");
        header.set("group_instance_id", encode_id(mls->group_instance));
        header.set("epoch", std::to_string(mls->epoch));
    }
    return header;
}

} // namespace

WireReply wire_error(Failure failure, std::string_view request_id) {
    const auto info = failure_info(failure.code);
    auto body = Json::object();
    body.set("code", std::string(info.name));
    body.set("request_id", std::string(request_id));
    body.set("retryable", info.retryable);
    if (failure.sequence) {
        body.set("sequence", std::to_string(*failure.sequence));
    }
    return {info.http, body.dump()};
}

WireReply wire_rate_limited(std::string_view request_id) {
    auto body = Json::object();
    body.set("code", "rate_limited");
    body.set("request_id", std::string(request_id));
    body.set("retryable", true);
    return {429, body.dump()};
}

WireReply append_record(Store& store, const Config& config, std::string_view token, Id conversation,
                        std::optional<Id> header_generation, std::string_view body,
                        NotificationHub& hub, RateLimiter& rate) {
    const auto bytes = std::as_bytes(std::span(body.data(), body.size()));
    const auto frame = wire::split_frame(bytes, wire::PayloadClass::Message);
    if (!frame) {
        return error(frame.error() == wire::FrameError::PayloadTooLarge ||
                             frame.error() == wire::FrameError::HeaderTooLarge
                         ? Error::PayloadTooLarge
                         : Error::InvalidArgument);
    }
    const auto header = parse_json(text_view(frame->header));
    if (!header || !header->is_object()) {
        return error(Error::InvalidArgument);
    }
    const auto request_id = get_text(*header, "request_id");
    if (request_id.empty() || request_id.size() > 128) {
        return error(Error::InvalidArgument);
    }
    const auto generation = parse_id(get_text(*header, "recovery_generation"));
    const auto room = parse_id(get_text(*header, "conversation_id"));
    const auto key = parse_id(get_text(*header, "client_message_id"));
    if (!(*header)["v"].equals_number(1) ||
        get_text(*header, "type") != "message.send" || !generation || room != conversation ||
        !key || *key == Id{} || (header_generation && header_generation != generation)) {
        return error(Error::InvalidArgument, request_id);
    }
    const auto session = session_for(store, config, token, *generation);
    if (!session) {
        return wire_error(session.error(), request_id);
    }
    if (!rate.take(RateClass::Write)) {
        return wire_rate_limited(request_id);
    }
    const auto wrong_sender = [&](const char* field) {
        return header->contains(field) && parse_id(get_text(*header, field)) != session->device;
    };
    if (wrong_sender("sender") || wrong_sender("device_id")) {
        return error(Error::InvalidArgument, request_id);
    }
    const auto profile = get_text(*header, "profile");
    const auto type = get_text(*header, "content_type");
    const auto payload = text_view(frame->payload);
    MessageFormat format;
    if (profile == "mls") {
        const auto group = parse_id(get_text(*header, "group_instance_id"));
        const auto epoch = parse_sequence(get_text(*header, "epoch"));
        if (type != "mls" || !group || *group == Id{} || !epoch || payload.empty()) {
            return error(Error::InvalidArgument, request_id);
        }
        format = MlsMessage{*group, *epoch};
    } else if (profile == "host") {
        const auto host = host_content(type);
        if (!host || payload.empty() ||
            (*host == HostContent::Text && !valid_utf8(payload)) ||
            (*host == HostContent::Json && !parse_json(payload)) ||
            header->contains("group_instance_id") || header->contains("epoch")) {
            return error(Error::InvalidArgument, request_id);
        }
        format = *host;
    } else {
        return error(Error::ProfileMismatch, request_id);
    }
    const auto receipt = store.append(*session, {conversation, *key, format, frame->payload});
    if (!receipt) {
        return wire_error(receipt.error(), request_id);
    }
    if (!receipt->replayed) {
        hub.hint(conversation, receipt->seq);
    }
    auto reply = Json::object();
    reply.set("v", 1);
    reply.set("type", "message.accepted");
    reply.set("request_id", request_id);
    reply.set("recovery_generation", encode_id(session->generation));
    reply.set("conversation_id", encode_id(conversation));
    reply.set("conversation_seq", std::to_string(receipt->seq));
    reply.set("replayed", receipt->replayed);
    return {200, reply.dump()};
}

WireReply read_records(Store& store, const Config& config, std::string_view token, Id generation,
                       const Read& query) {
    const auto session = session_for(store, config, token, generation);
    if (!session) {
        return wire_error(session.error());
    }
    const auto page = store.read(*session, query);
    if (!page) {
        return wire_error(page.error());
    }
    std::size_t payload_bytes = 0;
    for (const auto& event : page->events) {
        payload_bytes += event.payload.size();
    }
    std::string body;
    body.reserve(payload_bytes + page->events.size() * 400);
    for (const auto& event : page->events) {
        const auto header = event_header(event, query.conversation, generation).dump();
        append_size(body, static_cast<std::uint32_t>(4 + header.size() + event.payload.size()));
        append_size(body, static_cast<std::uint32_t>(header.size()));
        body.append(header);
        body.append(text_view(event.payload));
    }
    return {200, std::move(body), kEventsType, page->up_to};
}

std::optional<WireReply> wait_for_events(Store& store, const Config& config, std::string_view token,
                                         Id generation, Id conversation, Sequence after,
                                         bool final_check) {
    const auto session = session_for(store, config, token, generation);
    if (!session) {
        return wire_error(session.error());
    }
    const auto summary = store.conversation_summary(*session, conversation);
    if (!summary) {
        return wire_error(summary.error());
    }
    if (after > summary->last_seq) {
        return error(Error::InvalidArgument);
    }
    if (after < summary->after) {
        return wire_error(Failure{Error::CursorExpired, summary->after});
    }
    if (after == summary->last_seq) {
        if (final_check) {
            return WireReply{204, {}, {}, after};
        }
        return std::nullopt;
    }
    auto hint = Json::object();
    hint.set("v", 1);
    hint.set("type", "sync.hint");
    hint.set("conversation_id", encode_id(conversation));
    hint.set("recovery_generation", encode_id(generation));
    hint.set("up_to", std::to_string(summary->last_seq));
    return WireReply{200, hint.dump(), "application/json", summary->last_seq};
}

} // namespace lim::server
