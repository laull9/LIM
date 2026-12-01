import { ENCRYPTED_MEDIA_MIME, ENCRYPTED_MEDIA_OVERHEAD } from './encrypted-media'
import { fromBase64, MAX_MEDIA_BYTES, toBase64 } from './protocol'

export const VIDEO_CHUNK_BYTES = 256 * 1024
const CIPHER_CHUNK_BYTES = VIDEO_CHUNK_BYTES + ENCRYPTED_MEDIA_OVERHEAD

export interface VideoEncryption {
  alg: 'AES-256-GCM-CHUNKED-v1'
  key_base64: string
  nonce_base64: string
}

export function videoCipherSize(size: number) {
  return size + Math.ceil(size / VIDEO_CHUNK_BYTES) * ENCRYPTED_MEDIA_OVERHEAD
}

function validateSize(size: number) {
  if (!Number.isSafeInteger(size) || size < 1 || videoCipherSize(size) > MAX_MEDIA_BYTES) {
    throw new Error('无效的视频长度')
  }
}

function recordParams(prefix: Uint8Array, index: number, total: number) {
  const iv = new Uint8Array(12)
  iv.set(prefix)
  new DataView(iv.buffer).setUint32(8, index)
  const additionalData = new Uint8Array(8)
  const fields = new DataView(additionalData.buffer)
  fields.setUint32(0, 1)
  fields.setUint32(4, total)
  return { name: 'AES-GCM', iv, additionalData }
}

export async function encryptVideo(blob: Blob, signal: AbortSignal) {
  validateSize(blob.size)
  const rawKey = crypto.getRandomValues(new Uint8Array(32))
  const prefix = crypto.getRandomValues(new Uint8Array(8))
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt'])
  const parts: ArrayBuffer[] = []
  for (let offset = 0; offset < blob.size; offset += VIDEO_CHUNK_BYTES) {
    signal.throwIfAborted()
    const clear = await blob.slice(offset, offset + VIDEO_CHUNK_BYTES).arrayBuffer()
    const params = recordParams(prefix, offset / VIDEO_CHUNK_BYTES, blob.size)
    parts.push(await crypto.subtle.encrypt(params, key, clear))
  }
  signal.throwIfAborted()
  const encryption: VideoEncryption = {
    alg: 'AES-256-GCM-CHUNKED-v1', key_base64: toBase64(rawKey), nonce_base64: toBase64(prefix),
  }
  return { ciphertext: new Blob(parts, { type: ENCRYPTED_MEDIA_MIME }), encryption }
}

export type VideoRangeReader = (offset: number, length: number, signal: AbortSignal) => Promise<ArrayBuffer>

export async function decryptedVideoReader(encryption: VideoEncryption, size: number, read: VideoRangeReader) {
  validateSize(size)
  const rawKey = fromBase64(encryption.key_base64)
  const prefix = fromBase64(encryption.nonce_base64)
  if (rawKey.length !== 32 || prefix.length !== 8) throw new Error('无效的视频密钥或 IV')
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt'])
  return async (offset: number, length: number, signal: AbortSignal) => {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 1
      || length > VIDEO_CHUNK_BYTES || offset + length > size) throw new Error('无效的视频区间')
    const clear = new Uint8Array(length)
    const end = offset + length
    for (let cursor = offset; cursor < end;) {
      signal.throwIfAborted()
      const index = Math.floor(cursor / VIDEO_CHUNK_BYTES)
      const recordStart = index * VIDEO_CHUNK_BYTES
      const recordSize = Math.min(VIDEO_CHUNK_BYTES, size - recordStart)
      const encoded = await read(index * CIPHER_CHUNK_BYTES, recordSize + ENCRYPTED_MEDIA_OVERHEAD, signal)
      const record = await crypto.subtle.decrypt(recordParams(prefix, index, size), key, encoded)
      if (record.byteLength !== recordSize) throw new Error('无效的视频段长度')
      const next = Math.min(end, recordStart + recordSize)
      clear.set(new Uint8Array(record, cursor - recordStart, next - cursor), cursor - offset)
      cursor = next
    }
    signal.throwIfAborted()
    return clear.buffer
  }
}
