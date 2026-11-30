module;
#include <algorithm>
#include <chrono>
#include <cstddef>
#include <map>
#include <mutex>

export module lim.server.rate;
import lim.server.config;
import lim.storage;

export namespace lim::server {

enum class RateClass { None, Auth, Write };

class RateLimiter {
  public:
    explicit RateLimiter(const RateLimits& limits)
        : auth_{.tokens = static_cast<double>(limits.auth)}, auth_limit_(limits.auth),
          writes_{.tokens = static_cast<double>(limits.writes)}, write_limit_(limits.writes),
          claim_limit_(limits.claims) {}

    bool take(RateClass category) {
        const std::lock_guard lock(mutex_);
        switch (category) {
        case RateClass::None:
            return true;
        case RateClass::Auth:
            return auth_.take(auth_limit_, Clock::now());
        case RateClass::Write:
            return writes_.take(write_limit_, Clock::now());
        }
        return false;
    }

    bool take_claim(Id requester) {
        const std::lock_guard lock(mutex_);
        const auto now = Clock::now();
        auto entry = claims_.find(requester.bytes);
        if (entry == claims_.end()) {
            if (claims_.size() >= kMaxClaimRequesters) {
                // After one second of inactivity a bucket has fully refilled.
                std::erase_if(claims_, [&](const auto& claim) {
                    return now - claim.second.updated >= std::chrono::seconds(1);
                });
                if (claims_.size() >= kMaxClaimRequesters) {
                    return false;
                }
            }
            entry = claims_.emplace(requester.bytes, Bucket{claim_limit_, now}).first;
        }
        return entry->second.take(claim_limit_, now);
    }

  private:
    using Clock = std::chrono::steady_clock;
    static constexpr std::size_t kMaxClaimRequesters = 4096;

    struct Bucket {
        double tokens;
        Clock::time_point updated = Clock::now();

        bool take(double capacity, Clock::time_point now) {
            const auto seconds = std::chrono::duration<double>(now - updated).count();
            updated = now;
            tokens = std::min(capacity, tokens + seconds * capacity);
            if (tokens < 1) {
                return false;
            }
            tokens -= 1;
            return true;
        }
    };

    std::mutex mutex_;
    Bucket auth_;
    const double auth_limit_;
    Bucket writes_;
    const double write_limit_;
    const double claim_limit_;
    std::map<decltype(Id::bytes), Bucket> claims_;
};

} // namespace lim::server
