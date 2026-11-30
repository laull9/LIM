import { useEffect, useState } from 'react'
import { useChat } from './chat-context'
import { decryptMediaBlob, ENCRYPTED_MEDIA_MIME, encryptMediaBlob } from './encrypted-media'
import type { MediaEncryption } from './encrypted-media'
import type { Conversation, LimClient } from './protocol'
import type { MediaRef } from './rich-message'

interface MediaOptions {
  encryption?: MediaEncryption
  mimeType?: string
}

interface CachedUrl {
  url: string
  users: number
  cached: boolean
}

const urlCache = new Map<string, CachedUrl>()
const liveUrls = new Set<CachedUrl>()
const MAX_OBJECT_URLS = 64
const inflight = new Map<string, { controller: AbortController; promise: Promise<CachedUrl> }>()

function revoke(entry: CachedUrl) {
  if (liveUrls.delete(entry)) URL.revokeObjectURL(entry.url)
}

function touch(key: string, entry: CachedUrl) {
  urlCache.delete(key)
  urlCache.set(key, entry)
  if (urlCache.size <= MAX_OBJECT_URLS) return
  const oldest = urlCache.entries().next().value
  if (!oldest) return
  const [oldestKey, oldestEntry] = oldest
  urlCache.delete(oldestKey)
  oldestEntry.cached = false
  if (!oldestEntry.users) revoke(oldestEntry)
}

export function clearMediaObjectUrls() {
  for (const entry of liveUrls) revoke(entry)
  urlCache.clear()
  for (const { controller } of inflight.values()) controller.abort()
  inflight.clear()
}

export async function uploadChatMedia(
  client: LimClient, generation: string, conversation: Conversation, blob: Blob,
  name: string, mime: string, signal: AbortSignal, onProgress: (percent: number) => void,
): Promise<MediaRef> {
  const roomId = conversation.conversation_id
  if (conversation.profile === 'mls') {
    const { ciphertext, encryption } = await encryptMediaBlob(blob)
    signal.throwIfAborted()
    const meta = await client.uploadMedia(
      generation, roomId, ciphertext, 'encrypted.bin', ENCRYPTED_MEDIA_MIME, signal, onProgress,
    )
    return { mediaId: meta.media_id, mime, name, size: blob.size, encryption }
  }
  const meta = await client.uploadMedia(generation, roomId, blob, name, mime, signal, onProgress)
  return { mediaId: meta.media_id, mime: meta.mime_type, name: meta.filename || name, size: meta.size }
}

export async function fetchMediaBlob(fetcher: () => Promise<Blob>, options?: MediaOptions) {
  const blob = await fetcher()
  if (options?.encryption === undefined) return blob
  return decryptMediaBlob(await blob.arrayBuffer(), options.encryption, options.mimeType ?? 'application/octet-stream')
}

export function useMediaUrl(roomId: string | undefined, mediaId: string | undefined, options?: MediaOptions) {
  const { client, identity } = useChat()
  const { generation, device } = identity
  const encryption = options?.encryption
  const mimeType = options?.mimeType
  const encryptionKey = encryption === undefined
    ? undefined : [encryption?.alg, encryption?.sha256_hex, encryption?.key_base64, encryption?.iv_base64]
  const key = roomId && mediaId ? JSON.stringify([generation, device, roomId, mediaId, encryptionKey, mimeType]) : ''
  const [loaded, setLoaded] = useState<{ key: string; entry?: CachedUrl; error?: boolean }>({ key: '' })

  useEffect(() => {
    if (!roomId || !mediaId || !key) return
    let cancelled = false
    let retained: CachedUrl | undefined
    const retain = (entry: CachedUrl) => {
      if (cancelled || !liveUrls.has(entry)) return
      entry.users += 1
      retained = entry
      setLoaded({ key, entry })
    }

    const existing = urlCache.get(key)
    if (existing) touch(key, existing)
    let promise = existing ? Promise.resolve(existing) : inflight.get(key)?.promise
    if (!promise) {
      const controller = new AbortController()
      promise = fetchMediaBlob(
        () => client.fetchMedia(generation, roomId, mediaId, controller.signal), { encryption, mimeType },
      ).then((blob) => {
        controller.signal.throwIfAborted()
        const entry = { url: URL.createObjectURL(blob), users: 0, cached: true }
        liveUrls.add(entry)
        touch(key, entry)
        return entry
      }).finally(() => {
        if (inflight.get(key)?.controller === controller) inflight.delete(key)
      })
      inflight.set(key, { controller, promise })
    }

    void promise.then(retain, () => {
      if (!cancelled) setLoaded({ key, error: true })
    })
    return () => {
      cancelled = true
      if (retained) {
        retained.users -= 1
        if (!retained.cached && !retained.users) revoke(retained)
      }
    }
  }, [client, generation, roomId, mediaId, key, encryption, mimeType])

  const entry = (loaded.key === key ? loaded.entry : undefined) ?? urlCache.get(key)
  const url = entry && liveUrls.has(entry) ? entry.url : ''
  const error = !url && loaded.key === key && Boolean(loaded.error)
  return { url, loading: Boolean(key && !url && !error), error }
}

export async function downloadMedia(fetcher: () => Promise<Blob>, filename: string, options?: MediaOptions) {
  const blob = await fetchMediaBlob(fetcher, options)
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename || 'attachment'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export function useMediaDownload(roomId: string) {
  const { client, identity } = useChat()
  const [failed, setFailed] = useState('')
  const download = async (mediaId: string, filename: string, options?: MediaOptions) => {
    setFailed('')
    try {
      await downloadMedia(
        () => client.fetchMedia(identity.generation, roomId, mediaId, new AbortController().signal),
        filename,
        options,
      )
    } catch {
      setFailed(mediaId)
    }
  }
  return { download, failed }
}
