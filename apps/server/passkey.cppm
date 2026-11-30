module;
#include <algorithm>
#include <array>
#include <cstddef>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include <fido.h>
#include <fido/es256.h>
#include <fido/rs256.h>
#include <openssl/evp.h>
#include <openssl/x509.h>

export module lim.server.passkey;
import lim.server.json;
import lim.server.config;
import lim.storage;

export namespace lim::server {

[[nodiscard]] std::optional<std::string>
passkey_challenge(const PasskeyConfig& config, std::string_view client_data, bool registration);
[[nodiscard]] std::optional<PasskeyRecord>
read_passkey_registration(const PasskeyConfig& config, Id account, Sequence algorithm,
                          std::string_view credential_id, std::string_view authenticator_data);
[[nodiscard]] std::optional<Sequence> verify_passkey_assertion(const PasskeyConfig& config,
                                                               const PasskeyRecord& passkey,
                                                               std::string_view authenticator_data,
                                                               std::string_view client_data,
                                                               std::string_view signature);

} // namespace lim::server

namespace lim::server {
namespace {

constexpr std::size_t kRpHashBytes = 32;
constexpr std::size_t kAuthHeaderBytes = 37;
constexpr unsigned char kUserPresent = 0x01;
constexpr unsigned char kUserVerified = 0x04;
constexpr unsigned char kBackupEligible = 0x08;
constexpr unsigned char kBackedUp = 0x10;
constexpr unsigned char kAttestedKey = 0x40;

template <typename T, void (*Free)(T**)> struct FidoFree {
    void operator()(T* ptr) const noexcept { Free(&ptr); }
};

using FidoCredential = std::unique_ptr<fido_cred_t, FidoFree<fido_cred_t, fido_cred_free>>;
using FidoAssertion = std::unique_ptr<fido_assert_t, FidoFree<fido_assert_t, fido_assert_free>>;
using EcKey = std::unique_ptr<es256_pk_t, FidoFree<es256_pk_t, es256_pk_free>>;
using RsaKey = std::unique_ptr<rs256_pk_t, FidoFree<rs256_pk_t, rs256_pk_free>>;
using PublicKey = std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)>;

const unsigned char* bytes(std::string_view input) {
    return reinterpret_cast<const unsigned char*>(input.data());
}

bool valid_flags(unsigned char flags) {
    constexpr auto required = kUserPresent | kUserVerified;
    return (flags & required) == required && (!(flags & kBackedUp) || (flags & kBackupEligible));
}

bool rp_hash_matches(std::string_view rp_id, std::string_view authenticator_data) {
    std::array<unsigned char, kRpHashBytes> digest{};
    unsigned int size = 0;
    return EVP_Digest(rp_id.data(), rp_id.size(), digest.data(), &size, EVP_sha256(), nullptr) ==
               1 &&
           size == digest.size() &&
           std::ranges::equal(digest, std::span(bytes(authenticator_data), digest.size()));
}

PublicKey credential_key(const fido_cred_t* credential, Sequence algorithm) {
    const auto* data = fido_cred_pubkey_ptr(credential);
    const auto size = fido_cred_pubkey_len(credential);
    if (algorithm == COSE_ES256) {
        const EcKey key(es256_pk_new());
        if (key && es256_pk_from_ptr(key.get(), data, size) == FIDO_OK) {
            return PublicKey(es256_pk_to_EVP_PKEY(key.get()), EVP_PKEY_free);
        }
    } else {
        const RsaKey key(rs256_pk_new());
        if (key && rs256_pk_from_ptr(key.get(), data, size) == FIDO_OK) {
            return PublicKey(rs256_pk_to_EVP_PKEY(key.get()), EVP_PKEY_free);
        }
    }
    return PublicKey(nullptr, EVP_PKEY_free);
}

bool verify_signature(const fido_assert_t* assertion, Sequence algorithm,
                      const EVP_PKEY* public_key) {
    if (algorithm == COSE_ES256) {
        const EcKey key(es256_pk_new());
        return key && es256_pk_from_EVP_PKEY(key.get(), public_key) == FIDO_OK &&
               fido_assert_verify(assertion, 0, COSE_ES256, key.get()) == FIDO_OK;
    }
    if (algorithm == COSE_RS256) {
        const RsaKey key(rs256_pk_new());
        return key && rs256_pk_from_EVP_PKEY(key.get(), public_key) == FIDO_OK &&
               fido_assert_verify(assertion, 0, COSE_RS256, key.get()) == FIDO_OK;
    }
    return false;
}

} // namespace

std::optional<std::string> passkey_challenge(const PasskeyConfig& config,
                                             std::string_view client_data, bool registration) {
    const auto doc = parse_json(client_data);
    if (!doc || !doc->is_object() || !doc->contains("type") || !doc->contains("origin") ||
        !doc->contains("challenge") || !(*doc)["challenge"].is_string() ||
        (*doc)["type"] != (registration ? "webauthn.create" : "webauthn.get") ||
        (*doc)["origin"] != config.origin ||
        (doc->contains("crossOrigin") && !(*doc)["crossOrigin"].equals_boolean(false)) ||
        doc->contains("topOrigin")) {
        return std::nullopt;
    }
    auto challenge = (*doc)["challenge"].as_string();
    if (challenge.size() != 64 ||
        challenge.find_first_not_of("0123456789abcdef") != challenge.npos) {
        return std::nullopt;
    }
    return challenge;
}

std::optional<PasskeyRecord> read_passkey_registration(const PasskeyConfig& config, Id account,
                                                       Sequence algorithm,
                                                       std::string_view credential_id,
                                                       std::string_view authenticator_data) {
    if ((algorithm != COSE_ES256 && algorithm != COSE_RS256) ||
        authenticator_data.size() < kAuthHeaderBytes ||
        !rp_hash_matches(config.rp_id, authenticator_data)) {
        return std::nullopt;
    }
    const auto flags = bytes(authenticator_data)[kRpHashBytes];
    if (!valid_flags(flags) || !(flags & kAttestedKey)) {
        return std::nullopt;
    }
    // We request no attestation. libfido2 still decodes the authenticator's COSE key and ID.
    const FidoCredential credential(fido_cred_new());
    if (!credential ||
        fido_cred_set_type(credential.get(), static_cast<int>(algorithm)) != FIDO_OK ||
        fido_cred_set_authdata_raw(credential.get(), bytes(authenticator_data),
                                   authenticator_data.size()) != FIDO_OK ||
        fido_cred_id_len(credential.get()) != credential_id.size() ||
        !std::ranges::equal(std::span(fido_cred_id_ptr(credential.get()), credential_id.size()),
                            std::span(bytes(credential_id), credential_id.size()))) {
        return std::nullopt;
    }
    const auto key = credential_key(credential.get(), algorithm);
    const auto key_size = key ? i2d_PUBKEY(key.get(), nullptr) : 0;
    if (key_size <= 0 || key_size > 512) {
        return std::nullopt;
    }
    std::vector<std::byte> encoded(static_cast<std::size_t>(key_size));
    auto* next = reinterpret_cast<unsigned char*>(encoded.data());
    if (i2d_PUBKEY(key.get(), &next) != key_size) {
        return std::nullopt;
    }
    return PasskeyRecord{account, algorithm, std::move(encoded), (flags & kBackupEligible) != 0,
                         fido_cred_sigcount(credential.get())};
}

std::optional<Sequence> verify_passkey_assertion(const PasskeyConfig& config,
                                                 const PasskeyRecord& passkey,
                                                 std::string_view authenticator_data,
                                                 std::string_view client_data,
                                                 std::string_view signature) {
    if (authenticator_data.size() < kAuthHeaderBytes) {
        return std::nullopt;
    }
    const auto flags = bytes(authenticator_data)[kRpHashBytes];
    if (!valid_flags(flags) || (flags & kAttestedKey) ||
        ((flags & kBackupEligible) != 0) != passkey.backup_eligible) {
        return std::nullopt;
    }
    const auto* begin = reinterpret_cast<const unsigned char*>(passkey.public_key.data());
    const auto* next = begin;
    const PublicKey key(d2i_PUBKEY(nullptr, &next, static_cast<long>(passkey.public_key.size())),
                        EVP_PKEY_free);
    const FidoAssertion assertion(fido_assert_new());
    if (!key || next != begin + passkey.public_key.size() || !assertion ||
        fido_assert_set_count(assertion.get(), 1) != FIDO_OK ||
        fido_assert_set_rp(assertion.get(), config.rp_id.c_str()) != FIDO_OK ||
        fido_assert_set_up(assertion.get(), FIDO_OPT_TRUE) != FIDO_OK ||
        fido_assert_set_uv(assertion.get(), FIDO_OPT_TRUE) != FIDO_OK ||
        fido_assert_set_clientdata(assertion.get(), bytes(client_data), client_data.size()) !=
            FIDO_OK ||
        fido_assert_set_authdata_raw(assertion.get(), 0, bytes(authenticator_data),
                                     authenticator_data.size()) != FIDO_OK ||
        fido_assert_set_sig(assertion.get(), 0, bytes(signature), signature.size()) != FIDO_OK ||
        !verify_signature(assertion.get(), passkey.algorithm, key.get())) {
        return std::nullopt;
    }
    return fido_assert_sigcount(assertion.get(), 0);
}

} // namespace lim::server
