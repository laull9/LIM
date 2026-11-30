#include <algorithm>
#include <array>
#include <barrier>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <expected>
#include <memory>
#include <optional>
#include <span>
#include <string_view>
#include <thread>
#include <utility>
#include <variant>
#include <vector>

import lim.test;
import lim.storage;

using lim::test::check;

namespace {

lim::Id id(std::uint32_t value) {
    lim::Id result;
    for (auto& octet : std::span(result.bytes).first<4>()) {
        octet = static_cast<std::byte>(value & 0xff);
        value >>= 8;
    }
    return result;
}

const lim::Id kGeneration = id(1);
const lim::Session kAlice{id(2), id(3), kGeneration, id(4)};
const lim::Session kBob{id(5), id(6), kGeneration, id(7)};
const lim::Id kRoom = id(8);
const std::array kPayload{std::byte{0}, std::byte{0xff}, std::byte{'A'}};

template <typename T>
void has_error(const lim::Result<T>& result, lim::Error error,
               std::optional<lim::Sequence> seq = std::nullopt) {
    check(!result);
    if (result.error().code != error || result.error().sequence != seq) {
        std::fprintf(stderr, "error code %d, expected %d\n", static_cast<int>(result.error().code),
                     static_cast<int>(error));
        check(false);
    }
}

std::unique_ptr<lim::Store> open(const lim::StorageOptions& options) {
    auto opened = lim::open_store(options, kGeneration);
    if (!opened) {
        std::fprintf(stderr, "open error code %d\n", static_cast<int>(opened.error()));
        check(false);
    }
    return std::move(*opened);
}

void create_room(lim::Store& store, lim::Id room) {
    check(store.create_host_conversation(room));
    check(store.set_member(room, kAlice.device, true));
    check(store.set_member(room, kBob.device, true));
}

void round_trip(const lim::StorageOptions& options) {
    auto alice = open(options);
    auto bob = open(options);
    check(alice->register_device(kAlice));
    check(alice->register_device(kAlice));
    check(alice->register_device(kBob));
    auto forged = kAlice;
    forged.credential = kBob.credential;
    has_error(alice->register_device(forged), lim::Error::Unauthenticated);

    create_room(*alice, kRoom);
    check(alice->create_host_conversation(kRoom));
    const auto empty = bob->read(kBob, {kRoom, 0, {}});
    check(empty && empty->up_to == 0 && empty->events.empty());
    has_error(bob->read(kBob, {id(999), 0, {}}), lim::Error::NotFoundOrForbidden);
    has_error(bob->read(forged, {kRoom, 0, {}}), lim::Error::Unauthenticated);
    auto stale = kAlice;
    stale.generation = id(99);
    has_error(bob->read(stale, {kRoom, 0, {}}), lim::Error::RecoveryRequired);
    const auto wrong_generation = lim::open_store(options, stale.generation);
    check(!wrong_generation &&
          wrong_generation.error() == lim::StorageOpenError::GenerationMismatch);

    const lim::Append send{kRoom, id(10), lim::HostContent::Binary, kPayload};
    auto invalid = send;
    invalid.payload = {};
    has_error(alice->append(kAlice, invalid), lim::Error::InvalidArgument);
    const std::vector<std::byte> oversized(lim::kMessageBytes + 1);
    invalid.payload = oversized;
    has_error(alice->append(kAlice, invalid), lim::Error::PayloadTooLarge);
    invalid = send;
    invalid.format = lim::MlsMessage{id(11), 1};
    has_error(alice->append(kAlice, invalid), lim::Error::ProfileMismatch);

    const auto first = alice->append(kAlice, send);
    check(first && first->seq == 1 && !first->replayed);
    alice.reset();
    alice = open(options);
    const auto replay = alice->append(kAlice, send);
    check(replay && replay->seq == 1 && replay->replayed);
    auto changed = send;
    changed.payload = std::span(kPayload).subspan(1);
    has_error(alice->append(kAlice, changed), lim::Error::IdempotencyConflict);
    changed = send;
    changed.format = lim::HostContent::Text;
    has_error(alice->append(kAlice, changed), lim::Error::IdempotencyConflict);

    const auto second = bob->append(kBob, send);
    check(second && second->seq == 2 && !second->replayed);
    const auto page = bob->read(kBob, {kRoom, 0, 1});
    check(page && page->up_to == 1 && page->events.size() == 1);
    const auto& event = page->events[0];
    check(event.seq == 1 && event.sender_device == kAlice.device);
    check(event.kind == lim::EventKind::Message &&
          event.client_message_id == send.client_message_id);
    check(std::get<lim::HostContent>(event.format) == lim::HostContent::Binary);
    check(std::ranges::equal(event.payload, kPayload));
    has_error(bob->read(kBob, {kRoom, -1, {}}), lim::Error::InvalidArgument);
    has_error(bob->read(kBob, {kRoom, 2, 1}), lim::Error::InvalidArgument);
    has_error(bob->read(kBob, {kRoom, 0, 3}), lim::Error::InvalidArgument);

    has_error(alice->expire_through(kRoom, 3), lim::Error::InvalidArgument);
    check(alice->expire_through(kRoom, 1));
    check(alice->expire_through(kRoom, 0));
    has_error(alice->append(kAlice, send), lim::Error::IdempotencyExpired, 1);
    has_error(bob->read(kBob, {kRoom, 0, {}}), lim::Error::CursorExpired, 1);
    const auto tail = bob->read(kBob, {kRoom, 1, {}});
    check(tail && tail->up_to == 2 && tail->events.size() == 1 && tail->events[0].seq == 2);

    check(alice->set_member(kRoom, kBob.device, false));
    has_error(bob->read(kBob, {kRoom, 1, {}}), lim::Error::NotFoundOrForbidden);
    has_error(bob->append(kBob, send), lim::Error::NotFoundOrForbidden);
    check(alice->set_member(kRoom, kBob.device, true));
    has_error(bob->read(kBob, {kRoom, 1, {}}), lim::Error::CursorExpired, 2);
    has_error(bob->append(kBob, send), lim::Error::NotFoundOrForbidden);

    auto new_key = send;
    new_key.client_message_id = id(12);
    const auto third = bob->append(kBob, new_key);
    check(third && third->seq == 3);
    check(alice->set_member(kRoom, kBob.device, true));
    const auto rejoined = bob->read(kBob, {kRoom, 2, {}});
    check(rejoined && rejoined->events.size() == 1 && rejoined->events[0].seq == 3);
    // Pages own their bytes after subsequent transactions and connection close.
    bob.reset();
    check(std::ranges::equal(event.payload, kPayload));
}

void pagination(lim::Store& store) {
    const auto small_room = id(20);
    create_room(store, small_room);
    for (std::size_t index = 0; index < lim::kPageEvents + 1; ++index) {
        check(store.append(kAlice, {small_room, id(static_cast<std::uint32_t>(index)),
                                    lim::HostContent::Json, kPayload}));
    }
    auto first = store.read(kBob, {small_room, 0, {}});
    check(first && first->events.size() == lim::kPageEvents);
    check(store.append(kAlice, {small_room, id(999), lim::HostContent::Text, kPayload}));
    const auto second = store.read(kBob, {small_room, first->events.back().seq, first->up_to});
    check(second && second->up_to == first->up_to && second->events.size() == 1);
    check(second->events.front().seq == first->up_to);

    const auto big_room = id(21);
    create_room(store, big_room);
    const std::vector<std::byte> largest(lim::kMessageBytes, std::byte{0x81});
    constexpr auto capacity = lim::kPageBytes / (lim::kMessageBytes + lim::kHeaderBytes + 8);
    for (std::size_t index = 0; index <= capacity; ++index) {
        check(store.append(kAlice, {big_room, id(static_cast<std::uint32_t>(index)),
                                    lim::HostContent::Binary, largest}));
    }
    first = store.read(kBob, {big_room, 0, {}});
    check(first && first->events.size() == capacity);
    check(std::ranges::equal(first->events.back().payload, largest));
    const auto last = store.read(kBob, {big_room, first->events.back().seq, first->up_to});
    check(last && last->events.size() == 1 && last->events[0].seq == first->up_to);
}

void concurrent_writes(const lim::StorageOptions& options, lim::Store& alice) {
    auto other = open(options);
    const auto room = id(30);
    create_room(alice, room);
    const lim::Append cmd{room, id(31), lim::HostContent::Binary, kPayload};
    std::barrier start(2);
    std::optional<lim::Result<lim::Receipt>> other_receipt;
    std::jthread writer([&] {
        start.arrive_and_wait();
        other_receipt = other->append(kAlice, cmd);
    });
    start.arrive_and_wait();
    const auto receipt = alice.append(kAlice, cmd);
    writer.join();
    check(receipt && other_receipt && *other_receipt);
    check(receipt->seq == 1 && (*other_receipt)->seq == 1);
    check(receipt->replayed != (*other_receipt)->replayed);

    std::jthread second_writer([&] {
        start.arrive_and_wait();
        other_receipt = other->append(kBob, cmd);
    });
    start.arrive_and_wait();
    const auto revoked = alice.revoke_device(kBob.device);
    second_writer.join();
    check(revoked && other_receipt);
    if (!*other_receipt) {
        has_error(*other_receipt, lim::Error::DeviceRevoked);
    }
    const auto page = alice.read(kAlice, {room, 0, {}});
    check(page && page->events.size() == (*other_receipt ? 2 : 1));
    has_error(other->append(kBob, cmd), lim::Error::DeviceRevoked);
    has_error(other->read(kBob, {room, 0, {}}), lim::Error::DeviceRevoked);
    has_error(alice.set_member(room, kBob.device, true), lim::Error::DeviceRevoked);
    has_error(alice.register_device(kBob), lim::Error::DeviceRevoked);
}

lim::SecretDigest digest(lim::Id value) {
    lim::SecretDigest result{};
    std::ranges::copy(value.bytes, result.begin());
    return result;
}

lim::Session signup(lim::Store& store, std::uint32_t base, std::string_view name) {
    const auto result = store.register_account_with_login(
        id(base), name, name, "fixture-password-hash", id(base + 1), id(base + 2), "fixture",
        id(base + 3), digest(id(base + 4)), digest(id(base + 5)), 1, 100, 1000);
    if (!result) {
        std::fprintf(stderr, "register failed with %d\n", static_cast<int>(result.error().code));
    }
    check(result);
    return result->session;
}

void host_optimizations(lim::Store& store) {
    const auto alice = signup(store, 1000, "lin_liu");
    const auto bob = signup(store, 1010, "linXliu");
    const auto outsider = signup(store, 1020, "outsider");
    const auto duplicate_login = store.register_account_with_login(
        id(1030), "orphan", "Orphan", "hash", id(1001), id(1032), "fixture", id(1033),
        digest(id(1034)), digest(id(1035)), 1, 100, 1000);
    has_error(duplicate_login, lim::Error::TemporarilyUnavailable);
    has_error(store.account_by_username("orphan"), lim::Error::Unauthenticated);
    const auto reused = signup(store, 1030, "orphan");
    check(reused.account == id(1030));
    const auto invalid = store.account_by_username(std::string_view("lin_liu\0suffix", 14));
    has_error(invalid, lim::Error::TemporarilyUnavailable);
    const std::array unterminated{'l', 'i', 'n', '_', 'l', 'i', 'u', 'x'};
    const auto borrowed =
        store.account_by_username(std::string_view(unterminated.data(), unterminated.size() - 1));
    check(borrowed && borrowed->id == alice.account);

    const auto accounts = store.search_accounts(alice, "lin_", 20);
    check(accounts && accounts->size() == 1 && accounts->front().id == alice.account);
    check(store.create_account(id(1040), "x%\\y", "other", "hash"));
    const auto literal_search = store.search_accounts(alice, "x%\\", 20);
    check(literal_search && literal_search->size() == 1 && literal_search->front().id == id(1040));
    check(store.create_account(id(1041), "aaa", "friend of lin_liu", "hash"));
    const auto exact_match = store.search_accounts(alice, "lin_liu", 1);
    check(exact_match && exact_match->size() == 1 && exact_match->front().id == alice.account);
    const auto prefix_match = store.search_accounts(alice, "lin_", 1);
    check(prefix_match && prefix_match->size() == 1 && prefix_match->front().id == alice.account);

    const auto direct = id(1100);
    const std::array targets{bob.account};
    const auto started =
        store.start_conversation(alice, direct, targets, "direct", "Direct", "pair");
    check(started && started->members.size() == 2);
    has_error(store.start_conversation(outsider, id(1101), targets, "direct", "", "pair"),
              lim::Error::NotFoundOrForbidden);

    const auto media = id(1102);
    const auto expired = id(1103);
    check(store.create_media_upload(alice, direct, media, "image/png", "range.png", 10));
    check(store.put_media_chunk(alice, direct, media, 1, kPayload));
    check(store.put_media_chunk(alice, direct, media, 0, std::span(kPayload).first<2>()));
    check(store.put_media_chunk(alice, direct, media, 2, std::span(kPayload).last<1>()));
    check(store.complete_media_upload(alice, direct, media, 3));
    check(store.create_media_upload(alice, direct, expired, "image/png", "old.png", 1));
    check(store.put_media_chunk(alice, direct, expired, 0, kPayload));
    check(store.cleanup_stale_media_uploads(20));
    has_error(store.complete_media_upload(alice, direct, expired, 1),
              lim::Error::NotFoundOrForbidden);
    check(store.create_media_upload(alice, direct, expired, "image/png", "new.png", 20));
    has_error(store.complete_media_upload(alice, direct, expired, 1), lim::Error::InvalidArgument);
    const auto meta = store.get_media_meta(bob, direct, media);
    check(meta && meta->size_bytes == 6 && meta->filename == "range.png");
    const auto slice = store.read_media_range(bob, direct, media, 1, 4);
    const std::array wanted{kPayload[1], kPayload[0], kPayload[1], kPayload[2]};
    check(slice && std::ranges::equal(*slice, wanted));
    const auto empty = store.read_media_range(bob, direct, media, 6, 0);
    check(empty && empty->empty());
    has_error(store.read_media_range(bob, direct, media, 5, 2), lim::Error::InvalidArgument);
    has_error(store.get_media_meta(outsider, direct, media), lim::Error::NotFoundOrForbidden);

    for (std::uint32_t n = 1; n < 256; ++n) {
        check(store.start_conversation(alice, id(2000 + n), {}, "group", "Named room", ""));
    }
    has_error(store.start_conversation(alice, id(2300), {}, "group", "Full", ""),
              lim::Error::Overloaded);
    const std::array full_target{alice.account};
    has_error(store.start_conversation(outsider, id(2300), full_target, "group", "Full", ""),
              lim::Error::Overloaded);
    const auto repeated = store.start_conversation(alice, id(2300), targets, "direct", "", "pair");
    check(repeated && repeated->id == direct);
    std::optional<lim::Id> cursor;
    std::size_t count = 0;
    do {
        const auto page = store.list_conversations(alice, cursor);
        check(page && !page->conversations.empty() &&
              page->conversations.size() <= lim::kPageEvents);
        cursor = page->next_after;
        for (const auto& room : page->conversations) {
            check(room.account_scoped && room.profile == "host");
            check(room.members.size() == (room.id == direct ? 2 : 1));
        }
        count += page->conversations.size();
    } while (cursor);
    check(count == 256);
}

void contacts_contract(const lim::StorageOptions& options, lim::Store& store) {
    const auto alice = signup(store, 7000, "contact-alice");
    const auto bob = signup(store, 7010, "contact-bob");
    const auto charlie = signup(store, 7020, "contact-charlie");
    constexpr auto denied = lim::Error::NotFoundOrForbidden;

    const auto prefs = store.get_account_prefs(bob);
    check(prefs && prefs->direct_policy == "everyone" && prefs->call_policy == "contacts_only");
    check(store.set_account_prefs(bob, "contacts_only", {}, 1));
    has_error(store.set_account_prefs(bob, "nobody", {}, 1), lim::Error::InvalidArgument);
    const std::array targets{bob.account};
    const std::array reverse_targets{alice.account};
    const auto room = id(7100);
    const auto mls_room = id(7101);
    const auto create_key = id(7102);
    const auto group = id(7103);
    const std::array welcomes{lim::WelcomeUpload{bob.device, kPayload}};
    has_error(store.start_conversation(alice, room, targets, "direct", "", "contacts-pair"),
              denied);
    has_error(store.create_mls_conversation(alice, mls_room, create_key, targets, "direct", "",
                                            "contacts-mls", group, welcomes, 2),
              denied);
    has_error(store.update_contact(alice, bob.account, "Bob", {}, {}, 2), denied);
    has_error(store.update_contact(alice, bob.account, "\xed\xa0\x80", {}, {}, 2),
              lim::Error::InvalidArgument);
    has_error(store.send_contact_request(alice, id(7110), bob.account, "\xc0\x80", 2),
              lim::Error::InvalidArgument);
    has_error(store.send_contact_request(alice, id(7110), alice.account, "", 2),
              lim::Error::InvalidArgument);
    has_error(store.send_contact_request(alice, id(7110), id(9999), "", 2), denied);

    const auto request = store.send_contact_request(alice, id(7110), bob.account, "hello", 2);
    check(request && request->request.status == "pending" && !request->contact &&
          !request->auto_accepted);
    const auto revised = store.send_contact_request(alice, id(7111), bob.account, "retry", 3);
    check(revised && revised->request.id == id(7110) && revised->request.note == "retry" &&
          revised->request.created_at == 2 && revised->request.updated_at == 3);
    const auto pending = store.list_contact_requests(bob);
    check(pending && pending->outgoing.empty() && pending->incoming.size() == 1 &&
          pending->incoming.front().from_account == alice.account);
    has_error(store.respond_contact_request(alice, id(7110), true, 4), denied);
    has_error(store.respond_contact_request(charlie, id(7110), false, 4), denied);
    const auto mutual = store.send_contact_request(bob, id(7112), alice.account, "hello", 4);
    check(mutual && mutual->auto_accepted && mutual->request.id == id(7110) &&
          mutual->request.status == "accepted" && mutual->contact &&
          mutual->contact->account == alice.account);
    has_error(store.respond_contact_request(bob, id(7110), false, 4), denied);

    const auto saved = store.update_contact(alice, bob.account, "鲍勃", "同事", true, 5);
    check(saved && saved->remark == "鲍勃" && saved->group_tag == "同事" && saved->starred &&
          saved->updated_at == 5);
    const auto cleared = store.update_contact(alice, bob.account, "", {}, false, 6);
    check(cleared && cleared->remark.empty() && cleared->group_tag == "同事" && !cleared->starred &&
          cleared->updated_at == 6);
    const auto listed = store.list_contact_entries(alice);
    check(listed && listed->size() == 1 && listed->front().account == bob.account &&
          listed->front().group_tag == "同事");
    const auto remote = store.list_contact_entries(bob);
    check(remote && remote->size() == 1 && remote->front().account == alice.account &&
          remote->front().group_tag.empty());

    check(store.start_conversation(alice, room, targets, "direct", "", "contacts-pair"));
    for (const auto& actor : {alice, bob}) {
        check(store.register_identity(actor, kPayload, kPayload, kPayload, 1, 1000, 1));
    }
    const lim::Session bob_extra{bob.account, id(7107), kGeneration, id(7108)};
    const lim::Session bob_revoked{bob.account, id(7109), kGeneration, id(7117)};
    check(store.register_device(bob_extra));
    check(store.register_device(bob_revoked));
    check(store.revoke_device(bob_revoked.device));
    check(store.create_mls_conversation(alice, mls_room, create_key, targets, "direct", "",
                                        "contacts-mls", group, welcomes, 6));
    const auto call = store.can_call_conversation(alice, room);
    check(call && call->account == bob.account && call->allowed_devices.size() == 2 &&
          std::ranges::contains(call->allowed_devices, bob.device) &&
          std::ranges::contains(call->allowed_devices, bob_extra.device));
    const auto mls_call = store.can_call_conversation(alice, mls_room);
    check(mls_call && mls_call->account == bob.account &&
          mls_call->allowed_devices == std::vector{bob.device});
    const std::array requested_rooms{mls_room, id(9999), room, mls_room};
    const auto authorized = store.authorized_conversations(bob, requested_rooms);
    check(authorized && *authorized == std::vector{mls_room, room});
    const auto extra_authorized = store.authorized_conversations(bob_extra, requested_rooms);
    check(extra_authorized && *extra_authorized == std::vector{room});
    has_error(store.authorized_conversations(bob_revoked, requested_rooms),
              lim::Error::DeviceRevoked);
    const std::array<lim::Id, lim::kMaxConversationSubscriptions + 1> too_many{};
    has_error(store.authorized_conversations(bob, too_many), lim::Error::InvalidArgument);
    has_error(store.can_call_conversation(charlie, room), denied);
    has_error(store.can_call_conversation(alice, kRoom), denied);
    check(store.set_account_prefs(bob, {}, "nobody", 7));
    has_error(store.can_call_conversation(alice, room), denied);
    check(store.remove_contact(bob, alice.account));
    check(store.set_account_prefs(bob, {}, "everyone", 8));
    check(store.can_call_conversation(alice, room));
    check(store.set_account_prefs(bob, {}, "contacts_only", 9));
    has_error(store.can_call_conversation(alice, room), denied);
    has_error(store.start_conversation(alice, id(7105), targets, "direct", "", "contacts-pair"),
              denied);

    const auto rejected = store.send_contact_request(charlie, id(7113), bob.account, "", 10);
    check(rejected);
    const auto response = store.respond_contact_request(bob, id(7113), false, 11);
    check(response && response->request.status == "rejected" && !response->contact);
    check(store.send_contact_request(alice, id(7114), bob.account, "", 12));
    check(store.send_contact_request(bob, id(7115), charlie.account, "", 12));
    check(store.block_account(charlie, bob.account, 13));
    check(store.block_account(bob, alice.account, 13));
    const auto after_block = store.list_contact_requests(bob);
    check(after_block &&
          std::ranges::any_of(
              after_block->incoming,
              [](const auto& item) { return item.id == id(7114) && item.status == "canceled"; }) &&
          std::ranges::any_of(after_block->outgoing, [](const auto& item) {
              return item.id == id(7115) && item.status == "canceled";
          }));
    has_error(store.respond_contact_request(bob, id(7114), true, 14), denied);
    const auto blocks = store.list_blocks(bob);
    check(blocks && blocks->size() == 1 && blocks->front().id == alice.account);
    has_error(store.send_contact_request(alice, id(7116), bob.account, "", 14), denied);
    has_error(store.start_conversation(bob, id(7106), reverse_targets, "direct", "", ""), denied);
    has_error(store.create_mls_conversation(alice, mls_room, create_key, targets, "direct", "",
                                            "contacts-mls", group, welcomes, 14),
              denied);
    const lim::Append host_message{room, id(7120), lim::HostContent::Binary, kPayload};
    has_error(store.append(alice, host_message), denied);
    has_error(store.append(bob, host_message), denied);
    const lim::Append mls_message{mls_room, id(7121), lim::MlsMessage{group, 0}, kPayload};
    has_error(store.append(alice, mls_message), denied);

    check(store.unblock_account(bob, alice.account));
    check(store.append(alice, host_message));
    check(store.append(alice, mls_message));
    check(store.send_contact_request(alice, id(7122), bob.account, "", 15));
    const auto accepted = store.respond_contact_request(bob, id(7122), true, 16);
    check(accepted && accepted->contact && accepted->request.status == "accepted" &&
          !accepted->auto_accepted);
    check(store.can_call_conversation(alice, room));

    check(store.unblock_account(charlie, bob.account));
    auto second = open(options);
    std::barrier start(2);
    lim::Result<lim::ContactRequestOutcome> first_request;
    lim::Result<lim::ContactRequestOutcome> second_request;
    std::jthread opposing([&] {
        start.arrive_and_wait();
        second_request = second->send_contact_request(charlie, id(7123), bob.account, "", 17);
    });
    start.arrive_and_wait();
    first_request = store.send_contact_request(bob, id(7124), charlie.account, "", 17);
    opposing.join();
    check(first_request && second_request &&
          first_request->request.id == second_request->request.id &&
          first_request->auto_accepted != second_request->auto_accepted);
}

void mls_contract(const lim::StorageOptions& options, lim::Store& store) {
    const auto owner = signup(store, 3000, "mls-owner");
    const auto member = signup(store, 3010, "mls-member");
    const auto invitee = signup(store, 3020, "mls-invitee");
    const lim::Session extra{member.account, id(3030), kGeneration, id(3031)};
    const lim::Session unenrolled{member.account, id(3032), kGeneration, id(3033)};
    check(store.register_device(extra));
    check(store.register_device(unenrolled));
    for (const auto& session : {owner, member, extra, invitee}) {
        check(store.register_identity(session, kPayload, kPayload, kPayload, 1, 1000, 1));
    }
    has_error(store.register_identity(extra, std::span(kPayload).first<2>(), kPayload, kPayload, 2,
                                      1000, 1),
              lim::Error::IdempotencyConflict);
    const auto identity = store.get_account_identity(owner, member.account);
    check(identity && std::ranges::equal(identity->identity_pub, kPayload));
    check(identity->devices.size() == 2 && !identity->devices.front().revoked);

    const std::array member_packages{
        lim::KeyPackageUpload{id(3040), 1, kPayload, 100},
        lim::KeyPackageUpload{id(3041), 1, std::span(kPayload).first<2>(), 2},
    };
    const auto upload = store.upload_key_packages(member, member_packages, 1);
    check(upload && upload->uploaded == 2 && upload->available == 2);
    const auto extra_upload = store.upload_key_packages(
        extra, std::array{lim::KeyPackageUpload{id(3042), 1, kPayload, 100}}, 1);
    check(extra_upload && extra_upload->available == 1);
    const std::array targets{member.account};
    const std::array<lim::Id, lim::kMaxKeyPackageClaimAccounts + 1> excessive_claim{};
    has_error(store.claim_key_packages(owner, excessive_claim, 2), lim::Error::InvalidArgument);
    check(store.set_account_prefs(member, "contacts_only", {}, 2));
    has_error(store.claim_key_packages(owner, targets, 2), lim::Error::NotFoundOrForbidden);
    check(store.add_contact(member, owner.account, 2));
    check(store.block_account(owner, member.account, 2));
    has_error(store.claim_key_packages(owner, targets, 2), lim::Error::NotFoundOrForbidden);
    check(store.unblock_account(owner, member.account));
    check(store.block_account(member, owner.account, 2));
    has_error(store.claim_key_packages(owner, targets, 2), lim::Error::NotFoundOrForbidden);
    check(store.unblock_account(member, owner.account));
    check(store.add_contact(member, owner.account, 2));
    const auto claimed = store.claim_key_packages(owner, targets, 2);
    check(claimed && claimed->size() == 2 &&
          std::ranges::any_of(*claimed, [&](const auto& entry) { return entry.id == id(3040); }) &&
          std::ranges::any_of(*claimed, [&](const auto& entry) { return entry.id == id(3042); }));
    const auto no_packages = store.claim_key_packages(owner, targets, 2);
    check(no_packages && no_packages->empty());
    const auto upload_retry =
        store.upload_key_packages(member, std::span(member_packages).first<1>(), 2);
    check(upload_retry && upload_retry->uploaded == 0 && upload_retry->available == 0);
    std::array<std::array<std::byte, 1>, 65> package_bytes{};
    std::array<lim::KeyPackageUpload, 65> capacity_packages{};
    for (std::size_t n = 0; n < capacity_packages.size(); ++n) {
        package_bytes[n][0] = static_cast<std::byte>(n);
        capacity_packages[n] = {id(3100 + static_cast<std::uint32_t>(n)), 1, package_bytes[n], 100};
    }
    const auto full =
        store.upload_key_packages(member, std::span(capacity_packages).first<64>(), 2);
    check(full && full->available == 64);
    has_error(store.upload_key_packages(member, std::span(capacity_packages).last<1>(), 2),
              lim::Error::Overloaded);

    const auto room = id(3200);
    const auto group = id(3201);
    const auto create_key = id(3202);
    const std::array welcomes{lim::WelcomeUpload{member.device, kPayload},
                              lim::WelcomeUpload{extra.device, kPayload}};
    const auto created = store.create_mls_conversation(owner, room, create_key, targets, "group",
                                                       "MLS", "", group, welcomes, 3);
    check(created && created->id == room && created->profile == "mls" && created->epoch == 0 &&
          created->group_instance_id == group && created->members.size() == 2);
    const auto retried = store.create_mls_conversation(owner, id(3203), create_key, targets,
                                                       "group", "MLS", "", group, welcomes, 3);
    check(retried && retried->id == room);
    const auto single = id(3240);
    const auto upload_id = id(3241);
    constexpr std::string_view blind_mime = "application/octet-stream";
    check(store.put_media_single(owner, room, single, blind_mime, "", kPayload, 3));
    check(store.get_media_meta(member, room, single));
    has_error(store.get_media_meta(unenrolled, room, single), lim::Error::NotFoundOrForbidden);
    has_error(store.read_media_range(unenrolled, room, single, 0, 3),
              lim::Error::NotFoundOrForbidden);
    const auto raw = store.read_media_range(member, room, single, 0, 3);
    check(raw && std::ranges::equal(*raw, kPayload));
    check(store.create_media_upload(member, room, upload_id, blind_mime, "", 3));
    has_error(store.put_media_chunk(extra, room, upload_id, 0, kPayload),
              lim::Error::NotFoundOrForbidden);
    check(store.put_media_chunk(member, room, upload_id, 0, kPayload));
    has_error(store.complete_media_upload(extra, room, upload_id, 1),
              lim::Error::NotFoundOrForbidden);
    const auto first_welcome = store.get_mls_welcomes(member, room);
    check(first_welcome && first_welcome->size() == 1 &&
          first_welcome->front().group_instance_id == group && first_welcome->front().epoch == 0 &&
          first_welcome->front().join_seq == 0 &&
          std::ranges::equal(first_welcome->front().welcome_bytes, kPayload));
    has_error(store.get_mls_welcomes(unenrolled, room), lim::Error::NotFoundOrForbidden);
    has_error(store.append(unenrolled, {room, id(3204), lim::MlsMessage{group, 0}, kPayload}),
              lim::Error::NotFoundOrForbidden);
    has_error(store.append(owner, {room, id(3204), lim::HostContent::Text, kPayload}),
              lim::Error::ProfileMismatch);
    const lim::Append original{room, id(3204), lim::MlsMessage{group, 0}, kPayload};
    const auto receipt = store.append(owner, original);
    check(receipt && receipt->seq == 1 && !receipt->replayed);
    const auto initial = store.read(member, {room, 0, {}});
    check(initial && initial->events.size() == 1 &&
          std::get<lim::MlsMessage>(initial->events.front().format) == lim::MlsMessage{group, 0});

    has_error(store.commit_mls_change(member, room, id(3242), group, 0, kPayload,
                                      std::array{invitee.account}, {}, {}, {}, 4),
              lim::Error::NotFoundOrForbidden);
    has_error(store.commit_mls_change(owner, room, id(3243), group, 0, kPayload, {},
                                      std::array{owner.account}, {}, {}, 4),
              lim::Error::NotFoundOrForbidden);
    has_error(store.commit_mls_change(member, room, id(3244), group, 0, kPayload, {}, {},
                                      std::array{owner.device}, {}, 4),
              lim::Error::NotFoundOrForbidden);

    const std::vector<std::byte> control(lim::kControlBytes, std::byte{0x7f});
    auto other = open(options);
    std::barrier start(2);
    lim::Result<lim::MlsCommitReceipt> second;
    std::jthread writer([&] {
        start.arrive_and_wait();
        second =
            other->commit_mls_change(owner, room, id(3205), group, 0, control, {}, {}, {}, {}, 4);
    });
    start.arrive_and_wait();
    const auto first =
        store.commit_mls_change(owner, room, id(3206), group, 0, control, {}, {}, {}, {}, 4);
    writer.join();
    check(first.has_value() != second.has_value());
    has_error(first ? second : first, lim::Error::EpochConflict);
    const auto winning_key = first ? id(3206) : id(3205);
    const auto commit_replay =
        store.commit_mls_change(owner, room, winning_key, group, 0, control, {}, {}, {}, {}, 4);
    check(commit_replay && commit_replay->seq == 2 && commit_replay->replayed);
    has_error(store.commit_mls_change(owner, room, winning_key, group, 0, control, {}, {},
                                      std::array{extra.device}, {}, 4),
              lim::Error::IdempotencyConflict);
    const auto app_replay = store.append(owner, original);
    check(app_replay && app_replay->seq == 1 && app_replay->replayed);
    has_error(store.append(owner, {room, id(3207), lim::MlsMessage{group, 0}, kPayload}),
              lim::Error::EpochConflict);
    check(store.commit_mls_change(owner, room, id(3208), group, 1, control, {}, {}, {}, {}, 5));
    const auto page = store.read(member, {room, 0, {}});
    check(page && page->up_to == 3 && page->events.size() == 2);
    check(page->events.back().kind == lim::EventKind::MlsCommit &&
          page->events.back().created_at == 4 &&
          std::ranges::equal(page->events.back().payload, control));
    const auto next = store.read(member, {room, 2, page->up_to});
    check(next && next->events.size() == 1 && next->events.front().seq == 3);

    check(store.create_media_upload(owner, room, id(3245), blind_mime, "", 5));
    check(store.put_media_chunk(owner, room, id(3245), 0, kPayload));
    check(store.revoke_device(extra.device));
    check(store.remove_device(member, member.device));
    const auto frozen = store.conversation_summary(owner, room);
    check(frozen && frozen->rekey_required && frozen->epoch == 2);
    const auto revoked_identity = store.get_account_identity(owner, member.account);
    check(revoked_identity &&
          std::ranges::all_of(revoked_identity->devices, &lim::DeviceCertificate::revoked));
    has_error(store.get_mls_welcomes(member, room), lim::Error::DeviceRevoked);
    has_error(store.append(owner, {room, id(3209), lim::MlsMessage{group, 2}, kPayload}),
              lim::Error::RekeyRequired);
    has_error(store.put_media_single(owner, room, id(3246), blind_mime, "", kPayload, 6),
              lim::Error::RekeyRequired);
    has_error(store.create_media_upload(owner, room, id(3247), blind_mime, "", 6),
              lim::Error::RekeyRequired);
    has_error(store.put_media_chunk(owner, room, id(3245), 1, kPayload), lim::Error::RekeyRequired);
    has_error(store.complete_media_upload(owner, room, id(3245), 1), lim::Error::RekeyRequired);
    check(store.get_media_meta(owner, room, single));
    has_error(store.get_media_meta(member, room, single), lim::Error::DeviceRevoked);
    const auto partial_rekey = store.commit_mls_change(owner, room, id(3210), group, 2, kPayload,
                                                       {}, {}, std::array{extra.device}, {}, 6);
    check(partial_rekey && partial_rekey->rekey_required);
    has_error(store.append(owner, {room, id(3209), lim::MlsMessage{group, 3}, kPayload}),
              lim::Error::RekeyRequired);
    const std::array new_accounts{invitee.account};
    const std::array new_welcomes{lim::WelcomeUpload{invitee.device, kPayload}};
    has_error(store.commit_mls_change(owner, room, id(3211), group, 3, kPayload, new_accounts,
                                      std::array{member.account}, {}, new_welcomes, 7),
              lim::Error::InvalidArgument);
    const auto still_frozen = store.conversation_summary(owner, room);
    check(still_frozen && still_frozen->rekey_required && still_frozen->epoch == 3);
    const auto full_rekey = store.commit_mls_change(owner, room, id(3211), group, 3, kPayload,
                                                    new_accounts, std::array{member.account},
                                                    std::array{member.device}, new_welcomes, 7);
    check(full_rekey && !full_rekey->rekey_required);
    check(store.complete_media_upload(owner, room, id(3245), 1));
    const auto welcome = store.get_mls_welcomes(invitee, room);
    check(welcome && welcome->size() == 1 && welcome->front().epoch == 4 &&
          welcome->front().join_seq == 5);
    has_error(store.read(invitee, {room, 4, {}}), lim::Error::CursorExpired, 5);
    const auto resumed = store.append(owner, {room, id(3209), lim::MlsMessage{group, 4}, kPayload});
    check(resumed && resumed->seq == 6);
    const auto clear = store.conversation_summary(invitee, room);
    check(clear && !clear->rekey_required && clear->epoch == 4 && clear->after == 5 &&
          clear->members.size() == 2);

    const lim::Session invitee_login{invitee.account, id(3212), kGeneration, id(3213)};
    check(store.register_device(invitee_login));
    check(store.revoke_device(invitee_login.device));
    const lim::Append blocked{room, id(3214), lim::MlsMessage{group, 4}, kPayload};
    has_error(store.append(owner, blocked), lim::Error::RekeyRequired);
    check(store.commit_mls_change(owner, room, id(3215), group, 4, kPayload, {}, {}, {}, {}, 8));
    check(store.revoke_device(invitee_login.device));
    auto unblocked = blocked;
    unblocked.format = lim::MlsMessage{group, 5};
    check(store.append(owner, unblocked));

    const auto retention_room = id(3220);
    const auto retention_group = id(3221);
    check(store.create_mls_conversation(owner, retention_room, id(3222), {}, "group", "Retention",
                                        "", retention_group, {}, 3));
    const auto commit = [&](lim::Sequence epoch, lim::Sequence time) {
        return store.commit_mls_change(owner, retention_room,
                                       id(3230 + static_cast<std::uint32_t>(epoch)),
                                       retention_group, epoch, kPayload, {}, {}, {}, {}, time);
    };
    check(commit(0, 5));
    check(commit(1, 10));
    check(commit(2, 6));
    check(store.expire_before(10));
    has_error(store.read(owner, {retention_room, 0, {}}), lim::Error::CursorExpired, 1);
    has_error(commit(0, 5), lim::Error::IdempotencyExpired, 1);
    const auto survived = store.read(owner, {retention_room, 1, {}});
    check(survived && survived->events.size() == 2);
    check(store.expire_before(11));
    has_error(store.read(owner, {retention_room, 1, {}}), lim::Error::CursorExpired, 3);
}

void verify_migration(const lim::StorageOptions& options) {
    auto store = open(options);
    const auto summary = store->conversation_summary(kAlice, kRoom);
    check(summary && summary->after == 1 && summary->last_seq == 2 && summary->read_seq == 2 && summary->profile == "host" &&
          !summary->group_instance_id && summary->epoch == 0 && !summary->rekey_required);
    const auto page = store->read(kAlice, {kRoom, 1, {}});
    check(page && page->events.size() == 1 && page->events.front().seq == 2 &&
          page->events.front().created_at == 0 &&
          std::ranges::equal(page->events.front().payload, kPayload));
    has_error(store->append(kAlice, {kRoom, id(11), lim::HostContent::Binary, kPayload}),
              lim::Error::IdempotencyExpired, 1);
}

void verify_system_recovery(const lim::StorageOptions& options) {
    auto store = open(options);
    const auto alice = signup(*store, 4000, "recover-owner");
    const lim::DefaultRoomNames names{"Notes", "Notices", "Host actor", "Host device"};
    const auto rooms = store->ensure_default_conversations(alice.account, id(4010), id(4011),
                                                           id(4012), id(4013), "{}", "{}", names);
    check(rooms && rooms->self_room.title == "Notes" && rooms->system_room.title == "Notices");
    const auto before = store->read(alice, {id(4011), 0, {}});
    check(before && before->events.size() == 1 &&
          before->events.front().display_name == "Host actor");
    const auto system = before->events.front();
    const std::string challenge(64, 'a');
    constexpr std::string_view origin = "https://chat.example.test";
    check(store->issue_passkey_challenge(challenge, origin, id(4053), 1));
    check(store->passkey_registration_account(challenge, origin, 2) == id(4053));
    store.reset();
    const auto next_generation = id(4050);
    auto reviewed = alice;
    reviewed.generation = next_generation;
    reviewed.credential = id(4051);
    check(lim::recover_store(options, {kGeneration, next_generation, std::span(&reviewed, 1)}));
    auto recovered = lim::open_store(options, next_generation);
    check(recovered);
    has_error((*recovered)->passkey_registration_account(challenge, origin, 2),
              lim::Error::LoginTicketExpired);
    lim::Id system_credential = system.sender_device;
    system_credential.bytes.back() = std::byte{3};
    check((*recovered)
              ->check_session({system.sender_account, system.sender_device, next_generation,
                               system_credential}));
    check((*recovered)->append_system_notice(reviewed.account, id(4052), "{}"));
    const auto after = (*recovered)->read(reviewed, {id(4011), 0, {}});
    check(after && after->events.size() == 2 &&
          after->events.back().sender_device == system.sender_device);
}

void verify_locking(lim::Store& store, std::string_view mode) {
    const auto room_a = id(6000);
    const auto room_b = id(6001);
    if (mode == "lock-prepare") {
        check(store.register_device(kAlice));
        const lim::Session writer{id(6002), id(6003), kGeneration, id(6004)};
        check(store.register_device(writer));
        check(store.create_host_conversation(room_a));
        check(store.create_host_conversation(room_b));
        check(store.set_member(room_a, writer.device, true));
        check(store.set_member(room_b, kAlice.device, true));
    } else if (mode == "lock-write-a" || mode == "lock-after-revoke") {
        const lim::Session writer{id(6002), id(6003), kGeneration, id(6004)};
        const auto result =
            store.append(writer, {room_a, id(6005), lim::HostContent::Binary, kPayload});
        if (mode == "lock-write-a") {
            check(result && result->seq == 1);
        } else {
            has_error(result, lim::Error::DeviceRevoked);
        }
    } else if (mode == "lock-write-b") {
        const auto result =
            store.append(kAlice, {room_b, id(6006), lim::HostContent::Binary, kPayload});
        check(result && result->seq == 1);
    } else {
        check(mode == "lock-revoke");
        check(store.revoke_device(id(6003)));
    }
}

void verify_rejected_write(const lim::StorageOptions& options, bool fault_active) {
    auto store = open(options);
    const lim::Append cmd{kRoom, id(500), lim::HostContent::Binary, kPayload};
    const auto receipt = store->append(kAlice, cmd);
    if (fault_active) {
        has_error(receipt, lim::Error::TemporarilyUnavailable);
    } else {
        check(receipt && !receipt->replayed && receipt->seq == 4);
    }
    const auto page = store->read(kAlice, {kRoom, 3, {}});
    check(page && page->up_to == (fault_active ? 3 : 4));
    if (fault_active) {
        check(page->events.empty());
    } else {
        check(page->events.size() == 1 && page->events.front().client_message_id == id(500));
    }
}

} // namespace

int main(int argc, char** argv) {
    check(argc == 3 || argc == 4);
    const std::string_view backend(argv[1]);
    check(backend == "sqlite" || backend == "postgresql");
    const lim::StorageOptions options = backend == "sqlite"
                                            ? lim::StorageOptions(lim::SqliteOptions{argv[2]})
                                            : lim::StorageOptions(lim::PostgresOptions{argv[2]});
    if (argc == 4) {
        const std::string_view scenario(argv[3]);
        if (scenario == "unknown-schema") {
            const auto result = lim::open_store(options, kGeneration);
            check(!result && result.error() == lim::StorageOpenError::UnsupportedSchema);
        } else if (scenario == "migration-reject") {
            const auto result = lim::open_store(options, kGeneration);
            check(!result && result.error() == lim::StorageOpenError::InitializationFailed);
        } else if (scenario == "migration") {
            verify_migration(options);
        } else if (scenario == "recovery-system") {
            verify_system_recovery(options);
        } else if (scenario.starts_with("lock-")) {
            verify_locking(*open(options), scenario);
        } else {
            check(scenario == "write-reject" || scenario == "write-retry");
            verify_rejected_write(options, scenario == "write-reject");
        }
        return 0;
    }
    for (const lim::StorageOptions& invalid :
         {lim::StorageOptions(lim::SqliteOptions{}), lim::StorageOptions(lim::PostgresOptions{})}) {
        const auto result = lim::open_store(invalid, kGeneration);
        check(!result && result.error() == lim::StorageOpenError::InvalidConfiguration);
    }
    std::puts("round trip, authorization and retention");
    round_trip(options);
    auto store = open(options);
    std::puts("pagination and wire size budget");
    pagination(*store);
    std::puts("concurrent retries and device revocation");
    concurrent_writes(options, *store);
    std::puts("atomic registration, literal search, range reads, cleanup and conversation quota");
    host_optimizations(*store);
    std::puts("contacts, concurrent requests, privacy and direct messaging");
    contacts_contract(options, *store);
    std::puts("MLS directory, welcomes, concurrent commits, revocation and retention");
    mls_contract(options, *store);
}
