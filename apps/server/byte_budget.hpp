#pragma once

#include <atomic>
#include <cstddef>
#include <utility>

namespace lim::server_detail {

class ByteBudget {
  public:
    explicit ByteBudget(std::size_t limit) : limit_(limit) {}

    class Lease {
      public:
        explicit Lease(ByteBudget& budget) : budget_(budget) {}
        Lease(const Lease&) = delete;
        Lease& operator=(const Lease&) = delete;
        ~Lease() { budget_.used_.fetch_sub(size_); }

        bool try_reserve(std::size_t size) {
            auto used = budget_.used_.load();
            do {
                if (size > budget_.limit_ - used) {
                    return false;
                }
            } while (!budget_.used_.compare_exchange_weak(used, used + size));
            size_ += size;
            return true;
        }

        void release(std::size_t size) {
            size_ -= size;
            budget_.used_.fetch_sub(size);
        }

      private:
        ByteBudget& budget_;
        std::size_t size_ = 0;
    };

    static inline constexpr std::size_t kHttpBytes = 12 * 1024 * 1024;

  private:
    const std::size_t limit_;
    std::atomic<std::size_t> used_{0};
};

} // namespace lim::server_detail
