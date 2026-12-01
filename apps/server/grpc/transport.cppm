module;
#include <functional>
#include <memory>
#include <string>
#include <string_view>

export module lim.server.grpc_transport;
import lim.server.budget;
import lim.server.config;
import lim.server.hub;
import lim.server.rate;
import lim.storage;

// Protobuf's ARM64 parser requires its headers to be compiled in a regular translation unit.
export namespace lim::server {
extern "C++" {

enum class ChatMethod { Send, Read, List };

struct GrpcWebReply {
    std::string body;
    bool gzip = false;
};

using GrpcDispatch = std::function<bool(std::function<void()>)>;

GrpcWebReply grpc_web_error(Error error);
GrpcWebReply grpc_web_call(Store& store, const Config& config, NotificationHub& hub,
                           RateLimiter& rate, ChatMethod method, std::string_view token,
                           std::string_view frame, bool accepts_gzip);

class NativeGrpc {
  public:
    NativeGrpc(Store& store, const Config& config, NotificationHub& hub, RateLimiter& rate,
               ByteBudget& buffers, GrpcDispatch dispatch);
    ~NativeGrpc();

    [[nodiscard]] int port() const;

  private:
    struct State;
    std::unique_ptr<State> state_;
};

} // extern "C++"
} // namespace lim::server
