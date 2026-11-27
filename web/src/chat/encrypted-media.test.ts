import { describe, expect, it, vi } from 'vitest'
import { decryptMediaBlob, ENCRYPTED_MEDIA_OVERHEAD, encryptMediaBlob } from './encrypted-media'
import { fetchMediaBlob, uploadChatMedia } from './media'
import { LimClient, toBase64 } from './protocol'
import type { Conversation } from './protocol'

const mime = 'audio/ogg;codecs=opus'

function sample(size: number) {
  return Uint8Array.from({ length: size }, (_, i) => (i * 113 + (i >>> 8)) % 256)
}

describe('encrypted media', () => {
  it.each([512, 2 * 1024 * 1024])('round-trips %i bytes without leaking the MIME in the ciphertext', async (size) => {
    const original = sample(size)
    const { ciphertext, encryption } = await encryptMediaBlob(new Blob([original], { type: mime }))
    expect(ciphertext.type).toBe('application/octet-stream')
    expect(ciphertext.size).toBe(size + ENCRYPTED_MEDIA_OVERHEAD)
    expect(encryption.alg).toBe('AES-256-GCM')
    const decrypted = await decryptMediaBlob(await ciphertext.arrayBuffer(), encryption, mime)
    expect(decrypted.type).toBe(mime)
    expect(new Uint8Array(await decrypted.arrayBuffer())).toEqual(original)
  })

  it('rejects tampering, truncation, the wrong key or IV, and an incorrect plaintext digest', async () => {
    const { ciphertext, encryption } = await encryptMediaBlob(new Blob([sample(512)]))
    const encoded = await ciphertext.arrayBuffer()
    const corrupt = new Uint8Array(encoded.slice(0))
    corrupt[7] ^= 1
    await expect(decryptMediaBlob(corrupt.buffer, encryption, mime)).rejects.toMatchObject({ name: 'OperationError' })
    await expect(decryptMediaBlob(encoded.slice(0, -1), encryption, mime)).rejects.toMatchObject({ name: 'OperationError' })
    for (const [field, size] of [['key_base64', 32], ['iv_base64', 12]] as const) {
      const wrong = { ...encryption, [field]: toBase64(new Uint8Array(size)) }
      await expect(decryptMediaBlob(encoded, wrong, mime)).rejects.toMatchObject({ name: 'OperationError' })
    }
    await expect(decryptMediaBlob(encoded, { ...encryption, sha256_hex: '0'.repeat(64) }, mime))
      .rejects.toThrow('附件完整性校验失败')
  })
})

describe('media transfer', () => {
  const conversation = { conversation_id: crypto.randomUUID(), profile: 'mls', after: '0', last_seq: '0' } satisfies Conversation
  const generation = crypto.randomUUID()
  const mediaId = crypto.randomUUID()
  const filename = '原始录音.ogg'

  it.each(['host', 'mls'] as const)('uploads the expected bytes and metadata for %s', async (profile) => {
    const original = new Blob([sample(100)], { type: mime })
    const client = new LimClient('a'.repeat(64))
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers)
      const body = init?.body as Blob
      return Response.json({
        media_id: mediaId, conversation_id: conversation.conversation_id, size: body.size,
        mime_type: headers.get('content-type'), filename: decodeURIComponent(headers.get('x-lim-filename') ?? ''),
      })
    })
    vi.stubGlobal('fetch', fetch)
    try {
      const ref = await uploadChatMedia(client, generation, { ...conversation, profile }, original, filename, mime,
        new AbortController().signal, () => {})
      expect(ref).toMatchObject({ mediaId, mime, name: filename, size: original.size })
      expect(fetch).toHaveBeenCalledOnce()
      const [url, request] = fetch.mock.calls[0]
      const headers = new Headers(request?.headers)
      const uploaded = request?.body as Blob
      expect(url).toBe(`/v1/conversations/${conversation.conversation_id}/media`)
      if (profile === 'mls') {
        expect(headers.get('content-type')).toBe('application/octet-stream')
        expect(headers.get('x-lim-filename')).toBe('encrypted.bin')
        expect(uploaded.size).toBe(original.size + ENCRYPTED_MEDIA_OVERHEAD)
        expect(ref.encryption).toBeDefined()
      } else {
        expect(headers.get('content-type')).toBe(mime)
        expect(headers.get('x-lim-filename')).toBe(encodeURIComponent(filename))
        expect(uploaded).toBe(original)
        expect(ref.encryption).toBeUndefined()
      }
      const received = await fetchMediaBlob(async () => uploaded, { encryption: ref.encryption, mimeType: ref.mime })
      expect(received.type).toBe(mime)
      expect(await received.arrayBuffer()).toEqual(await original.arrayBuffer())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps chunked MLS uploads blind and joins to an authenticated object', async () => {
    const original = new Blob([sample(450 * 1024)], { type: 'video/mp4' })
    const client = new LimClient('a'.repeat(64))
    const base = `/v1/conversations/${conversation.conversation_id}/media-uploads`
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ media_id: mediaId, chunk_size: 384 * 1024, max_bytes: 20 * 1024 * 1024 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({
        media_id: mediaId, conversation_id: conversation.conversation_id,
        mime_type: 'application/octet-stream', filename: 'encrypted.bin', size: original.size + ENCRYPTED_MEDIA_OVERHEAD,
      }))
    vi.stubGlobal('fetch', fetch)
    try {
      const ref = await uploadChatMedia(client, generation, conversation, original, 'private.mp4', original.type,
        new AbortController().signal, () => {})
      const [[initUrl, init], ...parts] = fetch.mock.calls
      expect(initUrl).toBe(base)
      expect(JSON.parse(init?.body as string)).toEqual({ mime_type: 'application/octet-stream', filename: 'encrypted.bin' })
      expect(parts.map(([url]) => url)).toEqual([
        `${base}/${mediaId}/chunks/0`, `${base}/${mediaId}/chunks/1`, `${base}/${mediaId}/complete`,
      ])
      expect(JSON.parse(parts[2][1]?.body as string)).toEqual({ chunks: 2 })
      const chunks = parts.slice(0, 2).map(([, request]) => {
        expect(new Headers(request?.headers).get('content-type')).toBe('application/octet-stream')
        return request?.body as Blob
      })
      const joined = new Blob(chunks)
      const received = await fetchMediaBlob(async () => joined, { encryption: ref.encryption, mimeType: ref.mime })
      expect(ref).toMatchObject({ name: 'private.mp4', mime: original.type, size: original.size })
      expect(await received.arrayBuffer()).toEqual(await original.arrayBuffer())
    } finally {
      vi.unstubAllGlobals()
    }
  })

})
