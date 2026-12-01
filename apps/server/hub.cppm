module;
#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <mutex>
#include <optional>
#include <set>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

export module lim.server.hub;
import lim.server.json;
import lim.server.config;
import lim.storage;

export namespace lim::server {

struct IdLess {
    bool operator()(const Id& a, const Id& b) const { return a.bytes < b.bytes; }
};

enum class NoticeKind { Hint, Catalog, Recheck, Close, Signal };

struct Notice {
    NoticeKind kind;
    Id conversation{};
    Sequence up_to = 0;
    // Signal text is borrowed for the duration of the synchronous callback.
    std::string_view signal{};
};

struct CallKey {
    Id id;
    Id conversation;
};

enum class CallAction { Ringing, Accept, Reject, Ice, RestartRequest, RestartOffer, RestartAnswer, Hangup };

inline constexpr std::size_t kCallFrameBytes = 32 * 1024;

inline Json call_frame(CallKey key, std::string_view type) {
    auto frame = Json::object();
    frame.set("v", 1);
    frame.set("type", std::string(type));
    frame.set("call_id", encode_id(key.id));
    frame.set("conversation_id", encode_id(key.conversation));
    return frame;
}

class NotificationHub {
  public:
    using Watch = std::uint64_t;
    using Callback = std::function<void(Notice)>;
    static constexpr std::size_t kSubscriptions = kMaxConversationSubscriptions;

    Watch attach(Callback callback) {
        const std::lock_guard lock(mutex_);
        const auto watch = ++next_;
        if (stopping_) {
            callback({NoticeKind::Close});
        }
        observers_.emplace(watch, Observer{std::move(callback), {}, {}, {}});
        return watch;
    }

    void identify(Watch watch, const Session& session, std::optional<Id> login) {
        const std::lock_guard lock(mutex_);
        auto& observer = observers_.at(watch);
        observer.session = session;
        observer.login = login;
        accounts_[session.account].insert(watch);
        devices_[session.device].insert(watch);
        if (login) {
            logins_[*login].insert(watch);
        }
    }

    bool subscribe(Watch watch, std::span<const Id> conversations) {
        const std::lock_guard lock(mutex_);
        auto& observer = observers_.at(watch);
        auto combined = observer.rooms;
        combined.insert(conversations.begin(), conversations.end());
        if (combined.size() > kSubscriptions) {
            return false;
        }
        for (const auto& room : conversations) {
            rooms_[room].insert(watch);
        }
        observer.rooms = std::move(combined);
        return true;
    }

    void unsubscribe(Watch watch, std::span<const Id> conversations) {
        const std::lock_guard lock(mutex_);
        auto& observer = observers_.at(watch);
        for (const auto& room : conversations) {
            observer.rooms.erase(room);
            erase_index(rooms_, room, watch);
        }
    }

    void detach(Watch watch) {
        const std::lock_guard lock(mutex_);
        const auto& observer = observers_.at(watch);
        for (const auto& room : observer.rooms) {
            erase_index(rooms_, room, watch);
        }
        if (observer.session) {
            erase_index(accounts_, observer.session->account, watch);
            erase_index(devices_, observer.session->device, watch);
        }
        if (observer.login) {
            erase_index(logins_, *observer.login, watch);
        }
        observers_.erase(watch);
        const auto reconnect_until = Clock::now() + std::chrono::seconds(12);
        for (auto it = calls_.begin(); it != calls_.end();) {
            auto& call = it->second;
            if (call.caller_conn_id == watch) {
                if (call.answered_conn_id && call.caller_resume) {
                    call.caller_reconnect = reconnect_until;
                    signal_callee(call, resume_frame(call.key, false));
                    ++it;
                    continue;
                }
                signal_callee(call, hangup_frame(call.key, "failed"));
                it = calls_.erase(it);
            } else if (call.answered_conn_id == watch ||
                       (!call.answered_conn_id && !has_online_callee(call))) {
                if (call.answered_conn_id && call.callee_resume) {
                    call.callee_reconnect = reconnect_until;
                    signal_watch(call.caller_conn_id, resume_frame(call.key, false));
                    ++it;
                    continue;
                }
                signal_watch(call.caller_conn_id, hangup_frame(call.key, "failed"));
                it = calls_.erase(it);
            } else {
                ++it;
            }
        }
    }

    void invite(Watch watch, CallKey key, CallPeer peer, std::string_view frame,
                std::optional<Id> resume_token) {
        const std::lock_guard lock(mutex_);
        expire_calls_locked();
        if (stopping_) {
            return;
        }
        if (calls_.contains(key.id) || calls_.size() >= kMaxCalls) {
            signal_watch(watch, reason_frame(key, "call.reject", "busy"));
            return;
        }
        Call call{key,
                  watch,
                  *observers_.at(watch).session,
                  peer.account,
                  std::move(peer.allowed_devices),
                  {},
                  {},
                  Clock::now() + std::chrono::seconds(45),
                  resume_token};
        if (!has_online_callee(call)) {
            auto rejected = call_frame(key, "call.reject");
            rejected.set("reason", "declined");
            rejected.set("detail", "offline");
            signal_watch(watch, rejected.dump());
            return;
        }
        const auto entry = calls_.emplace(key.id, std::move(call)).first;
        signal_callee(entry->second, frame);
    }

    std::optional<std::pair<Session, Id>> call_accounts(Watch watch, CallKey key, CallAction action,
                                                        std::optional<Id> target) {
        const std::lock_guard lock(mutex_);
        expire_calls_locked();
        const auto* call = find_call(watch, key, action, target);
        return call ? std::optional(std::pair(call->caller, call->callee)) : std::nullopt;
    }

    bool relay_call(Watch watch, CallKey key, CallAction action, std::optional<Id> target,
                    const CallPeer& peer, std::string_view frame, std::optional<Id> resume_token) {
        const std::lock_guard lock(mutex_);
        expire_calls_locked();
        auto* call = find_call(watch, key, action, target);
        if (!call) {
            return false;
        }
        std::erase_if(call->allowed_devices, [&](Id device) {
            return !std::ranges::contains(peer.allowed_devices, device);
        });
        if (call->answered_device &&
            !std::ranges::contains(call->allowed_devices, *call->answered_device)) {
            signal_watch(call->caller_conn_id, hangup_frame(key, "failed"));
            calls_.erase(key.id);
            return false;
        }
        const auto& sender = *observers_.at(watch).session;
        const bool caller = call->caller_conn_id == watch;
        if (!caller && !std::ranges::contains(call->allowed_devices, sender.device)) {
            return false;
        }
        switch (action) {
        case CallAction::Ringing:
            signal_watch(call->caller_conn_id, frame);
            break;
        case CallAction::Accept: {
            call->answered_conn_id = watch;
            call->answered_device = sender.device;
            call->callee_resume = resume_token;
            signal_watch(call->caller_conn_id, frame);
            auto answered = call_frame(key, "call.answered_elsewhere");
            answered.set("accepted_by_device", encode_id(sender.device));
            signal_account(call->callee, answered.dump(), watch);
            break;
        }
        case CallAction::Reject:
            signal_watch(call->caller_conn_id, frame);
            signal_callee(*call, target ? hangup_frame(key, "cancel") : frame, watch);
            calls_.erase(key.id);
            break;
        case CallAction::Ice:
        case CallAction::RestartRequest:
        case CallAction::RestartOffer:
        case CallAction::RestartAnswer:
            if (caller) {
                signal_callee(*call, frame);
            } else {
                signal_watch(call->caller_conn_id, frame);
            }
            break;
        case CallAction::Hangup:
            if (caller) {
                signal_callee(*call, frame);
            } else {
                signal_watch(call->caller_conn_id, frame);
                if (!call->answered_conn_id) {
                    signal_callee(*call, target ? hangup_frame(key, "cancel") : frame, watch);
                }
            }
            calls_.erase(key.id);
            break;
        }
        return true;
    }

    std::optional<Session> call_resume_actor(Watch watch, CallKey key, Id token) {
        const std::lock_guard lock(mutex_);
        expire_calls_locked();
        const auto resume = find_resume(watch, key, token);
        return resume ? std::optional(resume->first->caller) : std::nullopt;
    }

    bool resume_call(Watch watch, CallKey key, Id token, const CallPeer& peer) {
        const std::lock_guard lock(mutex_);
        expire_calls_locked();
        const auto resume = find_resume(watch, key, token);
        if (!resume) {
            return false;
        }
        auto [call, caller] = *resume;
        if (call->callee != peer.account ||
            !std::ranges::contains(peer.allowed_devices, *call->answered_device)) {
            return false;
        }
        if (caller) {
            call->caller_conn_id = watch;
            call->caller_reconnect.reset();
        } else {
            call->answered_conn_id = watch;
            call->callee_reconnect.reset();
        }
        const auto other = caller ? *call->answered_conn_id : call->caller_conn_id;
        const bool peer_online = observers_.contains(other);
        signal_watch(watch, resume_frame(key, peer_online));
        if (peer_online) {
            signal_watch(other, resume_frame(key, true));
        }
        return true;
    }

    void fail_call(Watch watch, CallKey key, CallAction action) {
        const std::lock_guard lock(mutex_);
        if (const auto* call = find_call(watch, key, action)) {
            terminate_call(*call, "failed");
            calls_.erase(key.id);
        }
    }

    void cancel_calls_between(Id first, Id second) {
        const std::lock_guard lock(mutex_);
        std::erase_if(calls_, [&](const auto& entry) {
            const auto& call = entry.second;
            if ((call.caller.account == first && call.callee == second) ||
                (call.caller.account == second && call.callee == first)) {
                terminate_call(call, "failed");
                return true;
            }
            return false;
        });
    }

    void expire_calls() {
        const std::lock_guard lock(mutex_);
        expire_calls_locked();
    }

    void hint(Id conversation, Sequence seq) {
        const std::lock_guard lock(mutex_);
        deliver(rooms_, conversation, {NoticeKind::Hint, conversation, seq});
    }

    void catalog(Id account) {
        const std::lock_guard lock(mutex_);
        deliver(accounts_, account, {NoticeKind::Catalog});
    }

    void read_progress(Id account, Id source_device) {
        const std::lock_guard lock(mutex_);
        const auto others = accounts_.find(account);
        if (others == accounts_.end()) {
            return;
        }
        for (const auto watch : others->second) {
            const auto& observer = observers_.at(watch);
            if (observer.session && observer.session->device != source_device) {
                observer.callback({NoticeKind::Catalog});
            }
        }
    }

    void catalog(const ConversationSummary& summary) {
        for (const auto& member : summary.members) {
            catalog(member.id);
        }
    }

    void membership_changed(Id conversation, std::span<const Id> removed_accounts = {},
                            std::span<const Id> removed_devices = {}) {
        const std::lock_guard lock(mutex_);
        for (auto& [key, call] : calls_) {
            if (call.key.conversation == conversation) {
                std::erase_if(call.allowed_devices, [&](Id device) {
                    return std::ranges::contains(removed_devices, device);
                });
            }
        }
        std::erase_if(calls_, [&](const auto& entry) {
            const auto& call = entry.second;
            if (call.key.conversation != conversation ||
                (!std::ranges::contains(removed_accounts, call.caller.account) &&
                 !std::ranges::contains(removed_accounts, call.callee) &&
                 !std::ranges::contains(removed_devices, call.caller.device) &&
                 !(call.answered_device &&
                   std::ranges::contains(removed_devices, *call.answered_device)) &&
                 (call.answered_conn_id || has_online_callee(call)))) {
                return false;
            }
            terminate_call(call, "failed");
            return true;
        });
        const auto found = rooms_.find(conversation);
        if (found == rooms_.end()) {
            return;
        }
        auto& watches = found->second;
        std::erase_if(watches, [&](Watch watch) {
            auto& observer = observers_.at(watch);
            if (!observer.session) {
                observer.callback({NoticeKind::Recheck, conversation});
                return false;
            }
            const auto& session = *observer.session;
            if (!std::ranges::contains(removed_accounts, session.account) &&
                !std::ranges::contains(removed_devices, session.device)) {
                return false;
            }
            observer.rooms.erase(conversation);
            observer.callback({NoticeKind::Recheck, conversation});
            return true;
        });
        if (watches.empty()) {
            rooms_.erase(found);
        }
    }

    void device_changed(Id device) {
        const std::lock_guard lock(mutex_);
        const auto found = devices_.find(device);
        if (found != devices_.end()) {
            for (const auto watch : found->second) {
                deliver(accounts_, observers_.at(watch).session->account, {NoticeKind::Catalog});
            }
        }
    }

    void close_device(Id device) {
        const std::lock_guard lock(mutex_);
        deliver(devices_, device, {NoticeKind::Close});
        for (auto& [key, call] : calls_) {
            std::erase(call.allowed_devices, device);
        }
        std::erase_if(calls_, [&](const auto& entry) {
            const auto& call = entry.second;
            if (call.caller.device == device) {
                signal_callee(call, hangup_frame(call.key, "failed"));
                return true;
            }
            if (call.answered_device == device ||
                (!call.answered_conn_id && !has_online_callee(call))) {
                signal_watch(call.caller_conn_id, hangup_frame(call.key, "failed"));
                return true;
            }
            return false;
        });
    }

    void close_login(Id login) {
        const std::lock_guard lock(mutex_);
        deliver(logins_, login, {NoticeKind::Close});
    }

    std::vector<Session> online_sessions() {
        const std::lock_guard lock(mutex_);
        std::vector<Session> sessions;
        for (const auto& [device, watches] : devices_) {
            sessions.push_back(*observers_.at(*watches.begin()).session);
        }
        return sessions;
    }

    void stop() {
        const std::lock_guard lock(mutex_);
        stopping_ = true;
        for (const auto& [watch, observer] : observers_) {
            observer.callback({NoticeKind::Close});
        }
    }

  private:
    using Index = std::map<Id, std::set<Watch>, IdLess>;
    using Clock = std::chrono::steady_clock;
    static constexpr std::size_t kMaxCalls = 64;

    struct Call {
        CallKey key;
        Watch caller_conn_id;
        Session caller;
        Id callee;
        std::vector<Id> allowed_devices;
        std::optional<Watch> answered_conn_id;
        std::optional<Id> answered_device;
        Clock::time_point deadline;
        std::optional<Id> caller_resume = {};
        std::optional<Id> callee_resume = {};
        std::optional<Clock::time_point> caller_reconnect = {};
        std::optional<Clock::time_point> callee_reconnect = {};
    };

    static std::string resume_frame(CallKey key, bool peer_online) {
        auto frame = call_frame(key, "call.resumed");
        frame.set("peer_online", peer_online);
        return frame.dump();
    }

    static std::string reason_frame(CallKey key, std::string_view type, std::string_view reason) {
        auto frame = call_frame(key, type);
        frame.set("reason", std::string(reason));
        return frame.dump();
    }

    static std::string hangup_frame(CallKey key, std::string_view reason) {
        return reason_frame(key, "call.hangup", reason);
    }

    void signal_watch(Watch watch, std::string_view frame) {
        if (const auto found = observers_.find(watch); found != observers_.end()) {
            found->second.callback({NoticeKind::Signal, {}, 0, frame});
        }
    }

    void signal_account(Id account, std::string_view frame, Watch except_conn_id) {
        if (const auto found = accounts_.find(account); found != accounts_.end()) {
            for (const auto conn_id : found->second) {
                if (conn_id != except_conn_id) {
                    signal_watch(conn_id, frame);
                }
            }
        }
    }

    bool has_online_callee(const Call& call) const {
        return std::ranges::any_of(call.allowed_devices,
                                   [&](Id device) { return devices_.contains(device); });
    }

    void signal_callee(const Call& call, std::string_view frame, Watch except_conn_id = 0) {
        if (call.answered_conn_id) {
            signal_watch(*call.answered_conn_id, frame);
        } else {
            for (const auto device : call.allowed_devices) {
                if (const auto found = devices_.find(device); found != devices_.end()) {
                    for (const auto conn_id : found->second) {
                        if (conn_id != except_conn_id) {
                            signal_watch(conn_id, frame);
                        }
                    }
                }
            }
        }
    }

    void terminate_call(const Call& call, std::string_view reason) {
        const auto frame = hangup_frame(call.key, reason);
        signal_watch(call.caller_conn_id, frame);
        signal_callee(call, frame);
    }

    void expire_calls_locked() {
        const auto now = Clock::now();
        std::erase_if(calls_, [&](const auto& entry) {
            const auto& call = entry.second;
            if ((call.caller_reconnect && now >= *call.caller_reconnect) ||
                (call.callee_reconnect && now >= *call.callee_reconnect)) {
                terminate_call(call, "failed");
                return true;
            }
            if (!call.answered_conn_id && now >= call.deadline) {
                terminate_call(call, "timeout");
                return true;
            }
            return false;
        });
    }

    std::optional<std::pair<Call*, bool>> find_resume(Watch watch, CallKey key, Id token) {
        const auto found = calls_.find(key.id);
        if (stopping_ || found == calls_.end() || found->second.key.conversation != key.conversation ||
            !found->second.answered_device || !found->second.answered_conn_id) {
            return std::nullopt;
        }
        auto& call = found->second;
        const auto& session = *observers_.at(watch).session;
        if (session.account == call.caller.account && session.device == call.caller.device &&
            call.caller_resume == token) {
            return std::pair(&call, true);
        }
        if (session.account == call.callee && session.device == *call.answered_device &&
            call.callee_resume == token) {
            return std::pair(&call, false);
        }
        return std::nullopt;
    }

    Call* find_call(Watch watch, CallKey key, CallAction action, std::optional<Id> target = {}) {
        const auto found = calls_.find(key.id);
        if (stopping_ || found == calls_.end() ||
            found->second.key.conversation != key.conversation) {
            return nullptr;
        }
        auto& call = found->second;
        if (action == CallAction::RestartOffer) {
            return call.answered_conn_id && call.caller_conn_id == watch &&
                       (!target || call.answered_device == target) ? &call : nullptr;
        }
        if (action == CallAction::RestartRequest || action == CallAction::RestartAnswer) {
            return call.answered_conn_id == watch && (!target || *target == call.caller.device)
                       ? &call : nullptr;
        }
        if (action == CallAction::Ice || action == CallAction::Hangup) {
            if (call.caller_conn_id == watch) {
                return !target || call.answered_device == target ? &call : nullptr;
            }
        } else if (call.answered_conn_id) {
            return nullptr;
        }
        const auto& sender = *observers_.at(watch).session;
        return sender.account == call.callee &&
                       std::ranges::contains(call.allowed_devices, sender.device) &&
                       (!target || *target == call.caller.device) &&
                       (!call.answered_conn_id || call.answered_conn_id == watch)
                   ? &call
                   : nullptr;
    }

    struct Observer {
        Callback callback;
        std::optional<Session> session;
        std::optional<Id> login;
        std::set<Id, IdLess> rooms;
    };

    static void erase_index(Index& index, Id id, Watch watch) {
        const auto entry = index.find(id);
        if (entry != index.end()) {
            entry->second.erase(watch);
            if (entry->second.empty()) {
                index.erase(entry);
            }
        }
    }

    void deliver(const Index& index, Id id, Notice notice) {
        const auto entry = index.find(id);
        if (entry != index.end()) {
            for (const auto watch : entry->second) {
                observers_.at(watch).callback(notice);
            }
        }
    }

    std::mutex mutex_;
    std::map<Watch, Observer> observers_;
    Index rooms_;
    Index accounts_;
    Index devices_;
    Index logins_;
    std::map<Id, Call, IdLess> calls_;
    Watch next_ = 0;
    bool stopping_ = false;
};

class Subscription {
  public:
    Subscription(NotificationHub& hub, NotificationHub::Callback callback)
        : hub_(hub), watch_(hub.attach(std::move(callback))) {}
    Subscription(const Subscription&) = delete;
    Subscription& operator=(const Subscription&) = delete;
    ~Subscription() { hub_.detach(watch_); }
    NotificationHub::Watch watch() const { return watch_; }

  private:
    NotificationHub& hub_;
    NotificationHub::Watch watch_;
};

} // namespace lim::server
