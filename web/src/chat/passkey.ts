import { browserDeviceName, connectWithAccountDevice } from './auth'
import { beginPasskey, finishPasskey, fromBase64, LimError, toBase64 } from './protocol'
import type { PasskeyOperation } from './protocol'

const encode = (buffer: ArrayBuffer) => toBase64(new Uint8Array(buffer))
const TIMEOUT = 120_000

export function canUsePasskey(operation: PasskeyOperation) {
  return window.isSecureContext && typeof PublicKeyCredential !== 'undefined' &&
    (operation === 'login' || (typeof AuthenticatorAttestationResponse !== 'undefined' &&
      typeof AuthenticatorAttestationResponse.prototype.getAuthenticatorData === 'function'))
}

function accountId(handle: ArrayBuffer) {
  const bytes = new Uint8Array(handle)
  if (bytes.length !== 16) throw new LimError('invalid_response')
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

export async function connectPasskey(operation: PasskeyOperation, signal: AbortSignal) {
  const options = await beginPasskey(operation, signal)
  const challenge = fromBase64(options.challenge)
  const common = { challenge, timeout: TIMEOUT }

  if (operation === 'register') {
    if (!options.user_id_base64 || !options.username) throw new LimError('invalid_response')
    const user = fromBase64(options.user_id_base64)
    const credential = await navigator.credentials.create({
      publicKey: {
        ...common,
        rp: { id: options.rp_id, name: 'LIM' },
        user: { id: user, name: options.username, displayName: options.username },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        attestation: 'none',
      },
      signal,
    })
    if (!(credential instanceof PublicKeyCredential) ||
      !(credential.response instanceof AuthenticatorAttestationResponse)) throw new LimError('invalid_response')
    const { response } = credential
    return connectWithAccountDevice(accountId(user.buffer), device_id => finishPasskey({
      operation, device_id, device_name: browserDeviceName(),
      credential_id_base64: encode(credential.rawId),
      client_data_base64: encode(response.clientDataJSON),
      authenticator_data_base64: encode(response.getAuthenticatorData()),
      algorithm: response.getPublicKeyAlgorithm(),
    }, signal), signal)
  }

  const credential = await navigator.credentials.get({
    publicKey: { ...common, rpId: options.rp_id, userVerification: 'required' },
    signal,
  })
  if (!(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAssertionResponse) ||
    !credential.response.userHandle) throw new LimError('invalid_response')
  const { response } = credential
  const handle = credential.response.userHandle
  return connectWithAccountDevice(accountId(handle), device_id => finishPasskey({
    operation, device_id, device_name: browserDeviceName(),
    credential_id_base64: encode(credential.rawId),
    client_data_base64: encode(response.clientDataJSON),
    authenticator_data_base64: encode(response.authenticatorData),
    signature_base64: encode(response.signature),
    user_id_base64: encode(handle),
  }, signal), signal)
}
