import { fromBase64, toBase64 } from './protocol'

export interface MediaEncryption {
  alg: 'AES-256-GCM'
  key_base64: string
  iv_base64: string
  /** SHA-256 of the original plaintext. The ciphertext is authenticated by GCM. */
  sha256_hex: string
}

export const ENCRYPTED_MEDIA_OVERHEAD = 16
export const ENCRYPTED_MEDIA_MIME = 'application/octet-stream'

async function sha256Hex(bytes: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function encryptMediaBlob(blob: Blob): Promise<{ ciphertext: Blob; encryption: MediaEncryption }> {
  const rawKey = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt'])
  const plaintext = await blob.arrayBuffer()
  const [encrypted, sha256_hex] = await Promise.all([
    crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext),
    sha256Hex(plaintext),
  ])
  return {
    ciphertext: new Blob([encrypted], { type: ENCRYPTED_MEDIA_MIME }),
    encryption: { alg: 'AES-256-GCM', key_base64: toBase64(rawKey), iv_base64: toBase64(iv), sha256_hex },
  }
}

export async function decryptMediaBlob(
  ciphertext: ArrayBuffer, encryption: MediaEncryption, mimeType: string,
): Promise<Blob> {
  if (encryption?.alg !== 'AES-256-GCM' || !/^[0-9a-f]{64}$/.test(encryption.sha256_hex)) {
    throw new Error('无效的附件加密参数')
  }
  const rawKey = fromBase64(encryption.key_base64)
  const iv = fromBase64(encryption.iv_base64)
  if (rawKey.length !== 32 || iv.length !== 12) throw new Error('无效的附件密钥或 IV')
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt'])
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)
  if (await sha256Hex(plaintext) !== encryption.sha256_hex) throw new Error('附件完整性校验失败')
  return new Blob([plaintext], { type: mimeType })
}
