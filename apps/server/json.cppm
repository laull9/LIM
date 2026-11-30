module;
#include <concepts>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <limits>
#include <memory>
#include <new>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <type_traits>
#include <unordered_set>
#include <utility>
#include <variant>
#include <vector>

#include <yyjson.h>

export module lim.server.json;

export namespace lim::server {

// Values share their arena with readers. A write detaches only the value being changed.
class Json {
  public:
    Json(std::nullptr_t = nullptr) noexcept {}

    static Json object();
    static Json array();

    Json operator[](std::string_view key) const;
    Json operator[](std::size_t index) const;
    std::vector<Json> elements() const;
    bool contains(std::string_view key) const;
    std::size_t size() const;
    bool is_null() const;
    bool is_boolean() const;
    bool is_number() const;
    bool is_string() const;
    bool is_array() const;
    bool is_object() const;
    std::string as_string() const;
    bool as_bool() const;
    bool equals_boolean(bool expected) const;
    bool equals_number(std::int64_t expected) const;
    std::string dump() const;

    friend bool operator==(const Json& value, std::string_view expected);

    // Borrowed arguments are copied into the document during set or push_back.
    class Value {
      public:
        Value(std::nullptr_t value) : value_(value) {}
        Value(bool value) : value_(value) {}
        Value(const char* value) : value_(std::string_view(value)) {}
        Value(std::string_view value) : value_(value) {}
        Value(const std::string& value) : value_(std::string_view(value)) {}
        Value(const Json& value) : value_(&value) {}

        template <std::integral T>
            requires(!std::same_as<T, bool>)
        Value(T value)
            : value_(
                  static_cast<std::conditional_t<std::is_signed_v<T>, std::int64_t, std::uint64_t>>(
                      value)) {}

      private:
        friend class Json;
        std::variant<std::nullptr_t, bool, std::int64_t, std::uint64_t, std::string_view,
                     const Json*>
            value_;
    };

    void set(std::string_view key, Value value);
    void push_back(Value value);

  private:
    Json(std::shared_ptr<yyjson_mut_doc> doc, yyjson_mut_val* node)
        : doc_(std::move(doc)), node_(node) {}

    yyjson_mut_val* node() const { return doc_ ? node_ : nullptr; }
    void detach();
    yyjson_mut_val* copy_value(const Value& value);

    friend std::optional<Json> parse_json(std::string_view input);
    friend std::optional<std::int64_t> json_integer(const Json& value);
    std::shared_ptr<yyjson_mut_doc> doc_;
    yyjson_mut_val* node_ = nullptr;
};

[[nodiscard]] std::optional<Json> parse_json(std::string_view input);
[[nodiscard]] std::optional<std::int64_t> json_integer(const Json& value);

} // namespace lim::server

namespace lim::server {
namespace {

constexpr std::size_t kJsonDepth = 32;

template <typename T> T* require_allocation(T* result) {
    if (!result) {
        throw std::bad_alloc{};
    }
    return result;
}

std::shared_ptr<yyjson_mut_doc> own_doc(yyjson_mut_doc* doc) {
    return {require_allocation(doc), yyjson_mut_doc_free};
}

yyjson_mut_val* string_node(yyjson_mut_doc* doc, std::string_view text) {
    return yyjson_mut_strncpy(doc, text.empty() ? "" : text.data(), text.size());
}

bool valid_tree(yyjson_val* node, std::size_t depth) {
    if (depth > kJsonDepth) {
        return false;
    }
    if (yyjson_is_obj(node)) {
        std::unordered_set<std::string_view> keys;
        auto fields = yyjson_obj_iter_with(node);
        while (auto* key = yyjson_obj_iter_next(&fields)) {
            const std::string_view name(yyjson_get_str(key), yyjson_get_len(key));
            if (!keys.insert(name).second || !valid_tree(yyjson_obj_iter_get_val(key), depth + 1)) {
                return false;
            }
        }
    } else if (yyjson_is_arr(node)) {
        auto elements = yyjson_arr_iter_with(node);
        while (auto* element = yyjson_arr_iter_next(&elements)) {
            if (!valid_tree(element, depth + 1)) {
                return false;
            }
        }
    }
    return true;
}

} // namespace

Json Json::object() {
    auto doc = own_doc(yyjson_mut_doc_new(nullptr));
    auto* root = require_allocation(yyjson_mut_obj(doc.get()));
    return {std::move(doc), root};
}

Json Json::array() {
    auto doc = own_doc(yyjson_mut_doc_new(nullptr));
    auto* root = require_allocation(yyjson_mut_arr(doc.get()));
    return {std::move(doc), root};
}

Json Json::operator[](std::string_view key) const {
    auto* child = yyjson_mut_obj_getn(node(), key.empty() ? "" : key.data(), key.size());
    return child ? Json(doc_, child) : Json{};
}

Json Json::operator[](std::size_t index) const {
    auto* child = yyjson_mut_arr_get(node(), index);
    return child ? Json(doc_, child) : Json{};
}

std::vector<Json> Json::elements() const {
    std::vector<Json> values;
    values.reserve(yyjson_mut_arr_size(node()));
    auto iter = yyjson_mut_arr_iter_with(node());
    while (auto* child = yyjson_mut_arr_iter_next(&iter)) {
        values.push_back(Json(doc_, child));
    }
    return values;
}

bool Json::contains(std::string_view key) const {
    return yyjson_mut_obj_getn(node(), key.empty() ? "" : key.data(), key.size()) != nullptr;
}

std::size_t Json::size() const {
    if (is_array()) {
        return yyjson_mut_arr_size(node());
    }
    if (is_object()) {
        return yyjson_mut_obj_size(node());
    }
    return is_string() ? yyjson_mut_get_len(node()) : 0;
}

bool Json::is_null() const { return !node() || yyjson_mut_is_null(node()); }
bool Json::is_boolean() const { return yyjson_mut_is_bool(node()); }
bool Json::is_number() const { return yyjson_mut_is_num(node()); }
bool Json::is_string() const { return yyjson_mut_is_str(node()); }
bool Json::is_array() const { return yyjson_mut_is_arr(node()); }
bool Json::is_object() const { return yyjson_mut_is_obj(node()); }

std::string Json::as_string() const {
    const auto* text = yyjson_mut_get_str(node());
    if (!text) {
        throw std::domain_error("Expected a JSON string");
    }
    return {text, yyjson_mut_get_len(node())};
}

bool Json::as_bool() const {
    if (!is_boolean()) {
        throw std::domain_error("Expected a JSON boolean");
    }
    return yyjson_mut_get_bool(node());
}

bool Json::equals_boolean(bool expected) const {
    return is_boolean() && yyjson_mut_get_bool(node()) == expected;
}

bool Json::equals_number(std::int64_t expected) const {
    if (yyjson_mut_is_sint(node())) {
        return yyjson_mut_get_sint(node()) == expected;
    }
    if (yyjson_mut_is_uint(node())) {
        return expected >= 0 && yyjson_mut_get_uint(node()) == static_cast<std::uint64_t>(expected);
    }
    return yyjson_mut_is_real(node()) &&
           yyjson_mut_get_real(node()) == static_cast<double>(expected);
}

bool operator==(const Json& value, std::string_view expected) {
    return yyjson_mut_equals_strn(value.node(), expected.empty() ? "" : expected.data(),
                                  expected.size());
}

std::string Json::dump() const {
    if (!node()) {
        return "null";
    }
    std::size_t length = 0;
    const std::unique_ptr<char, decltype(&std::free)> text(yyjson_mut_val_write(node(), 0, &length),
                                                           std::free);
    if (!text) {
        throw std::runtime_error("Could not serialize JSON");
    }
    return {text.get(), length};
}

void Json::detach() {
    if (doc_.use_count() == 1) {
        return;
    }
    auto doc = own_doc(yyjson_mut_doc_new(nullptr));
    node_ = require_allocation(yyjson_mut_val_mut_copy(doc.get(), node()));
    doc_ = std::move(doc);
}

yyjson_mut_val* Json::copy_value(const Value& value) {
    auto* doc = doc_.get();
    return require_allocation(std::visit(
        [&](const auto& item) -> yyjson_mut_val* {
            using T = std::remove_cvref_t<decltype(item)>;
            if constexpr (std::same_as<T, std::nullptr_t>) {
                return yyjson_mut_null(doc);
            } else if constexpr (std::same_as<T, bool>) {
                return yyjson_mut_bool(doc, item);
            } else if constexpr (std::same_as<T, std::int64_t>) {
                return yyjson_mut_sint(doc, item);
            } else if constexpr (std::same_as<T, std::uint64_t>) {
                return yyjson_mut_uint(doc, item);
            } else if constexpr (std::same_as<T, std::string_view>) {
                return string_node(doc, item);
            } else {
                return item->node() ? yyjson_mut_val_mut_copy(doc, item->node())
                                    : yyjson_mut_null(doc);
            }
        },
        value.value_));
}

void Json::set(std::string_view key, Value value) {
    if (!is_object()) {
        throw std::domain_error("Expected a JSON object");
    }
    detach();
    auto* field = require_allocation(string_node(doc_.get(), key));
    yyjson_mut_obj_put(node(), field, copy_value(value));
}

void Json::push_back(Value value) {
    if (!is_array()) {
        throw std::domain_error("Expected a JSON array");
    }
    detach();
    yyjson_mut_arr_append(node(), copy_value(value));
}

std::optional<Json> parse_json(std::string_view input) {
    const std::unique_ptr<yyjson_doc, decltype(&yyjson_doc_free)> parsed(
        yyjson_read(input.data(), input.size(), 0), yyjson_doc_free);
    if (!parsed || !valid_tree(yyjson_doc_get_root(parsed.get()), 0)) {
        return std::nullopt;
    }
    auto doc = own_doc(yyjson_doc_mut_copy(parsed.get(), nullptr));
    auto* root = yyjson_mut_doc_get_root(doc.get());
    return Json(std::move(doc), root);
}

std::optional<std::int64_t> json_integer(const Json& value) {
    auto* node = value.node();
    if (yyjson_mut_is_sint(node) && yyjson_mut_get_sint(node) >= 0) {
        return yyjson_mut_get_sint(node);
    }
    if (yyjson_mut_is_uint(node) &&
        yyjson_mut_get_uint(node) <=
            static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max())) {
        return static_cast<std::int64_t>(yyjson_mut_get_uint(node));
    }
    return std::nullopt;
}

} // namespace lim::server
