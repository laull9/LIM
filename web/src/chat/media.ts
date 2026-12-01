import { useEffect, useRef, useState } from 'react'
import { useChat } from './chat-context'
import { decryptMediaBlob, ENCRYPTED_MEDIA_MIME, ENCRYPTED_MEDIA_OVERHEAD, encryptMediaBlob } from './encrypted-media'
import type { MediaEncryption } from './encrypted-media'
import type { Conversation, LimClient } from './protocol'
import type { MediaRef } from './rich-message'
import { encryptVideo, VIDEO_CHUNK_BYTES } from './video-crypto'
import { videoRangeReader } from './video-stream'

interface MediaOptions {
  encryption?: MediaEncryption
  mimeType?: string
  maxBytes?: number
  video?: MediaRef
}

interface CachedUrl {
  key: string
  url: string
  bytes: number
  users: number
  cached: boolean
}

const urlCache = new Map<string, CachedUrl>()
const liveUrls = new Set<CachedUrl>()
const MAX_OBJECT_URLS = 64
const MAX_CACHED_BYTES = 8 * 1024 * 1024
let cachedBytes = 0
const inflight = new Map<string, {
  controller: AbortController; promise: Promise<CachedUrl>; users: number; cancelTimer?: ReturnType<typeof setTimeout>
}>()
type EncryptedUpload =
  | { kind: 'attachment'; value: Awaited<ReturnType<typeof encryptMediaBlob>> }
  | { kind: 'video'; value: Awaited<ReturnType<typeof encryptVideo>> }
const encryptedUploads = new WeakMap<Blob, { client: LimClient; scope: string; upload: EncryptedUpload }>()

function revoke(entry: CachedUrl) {
  if (liveUrls.delete(entry)) URL.revokeObjectURL(entry.url)
}

function evict(key: string, entry: CachedUrl) {
  urlCache.delete(key)
  cachedBytes -= entry.bytes
  entry.cached = false
  if (!entry.users) revoke(entry)
}

function touch(key: string, entry: CachedUrl) {
  if (!urlCache.delete(key)) cachedBytes += entry.bytes
  urlCache.set(key, entry)
  while (urlCache.size > MAX_OBJECT_URLS || cachedBytes > MAX_CACHED_BYTES) {
    const oldest = urlCache.entries().next().value
    if (!oldest) break
    evict(...oldest)
  }
}

export function clearMediaObjectUrls(roomId?: string, mediaIds?: Set<string>) {
  const matches = (key: string) => {
    if (!roomId) return true
    const [, , room, media] = JSON.parse(key) as string[]
    return room === roomId && (!mediaIds || mediaIds.has(media))
  }
  for (const [key, entry] of urlCache) {
    if (!matches(key)) continue
    evict(key, entry)
    revoke(entry)
  }
  for (const entry of liveUrls) if (matches(entry.key)) revoke(entry)
  for (const [key, { controller, cancelTimer }] of inflight) {
    if (!matches(key)) continue
    inflight.delete(key)
    clearTimeout(cancelTimer)
    controller.abort()
  }
}

export async function uploadChatMedia(
  client: LimClient, generation: string, conversation: Conversation, blob: Blob,
  name: string, mime: string, signal: AbortSignal, onProgress: (percent: number) => void,
): Promise<MediaRef> {
  const roomId = conversation.conversation_id
  if (conversation.profile === 'mls') {
    const scope = `${generation}/${roomId}`
    const previous = encryptedUploads.get(blob)
    const value = previous?.client === client && previous.scope === scope && previous.upload.kind === 'attachment'
      ? previous.upload.value : await encryptMediaBlob(blob)
    const { ciphertext, encryption } = value
    signal.throwIfAborted()
    encryptedUploads.set(blob, { client, scope, upload: { kind: 'attachment', value } })
    const meta = await client.uploadMedia(
      generation, roomId, ciphertext, 'encrypted.bin', ENCRYPTED_MEDIA_MIME, signal, onProgress,
    )
    encryptedUploads.delete(blob)
    return { mediaId: meta.media_id, mime, name, size: blob.size, encryption }
  }
  const meta = await client.uploadMedia(generation, roomId, blob, name, mime, signal, onProgress)
  return { mediaId: meta.media_id, mime: meta.mime_type, name: meta.filename || name, size: meta.size }
}

export async function uploadChatVideo(
  client: LimClient, generation: string, conversation: Conversation, blob: Blob,
  name: string, mime: string, signal: AbortSignal, onProgress: (percent: number) => void,
): Promise<MediaRef> {
  if (conversation.profile !== 'mls') {
    return uploadChatMedia(client, generation, conversation, blob, name, mime, signal, onProgress)
  }
  const scope = `${generation}/${conversation.conversation_id}`
  const previous = encryptedUploads.get(blob)
  const value = previous?.client === client && previous.scope === scope && previous.upload.kind === 'video'
    ? previous.upload.value : await encryptVideo(blob, signal)
  const { ciphertext, encryption: videoEncryption } = value
  encryptedUploads.set(blob, { client, scope, upload: { kind: 'video', value } })
  const { media_id: mediaId } = await client.uploadMedia(
    generation, conversation.conversation_id, ciphertext, 'encrypted.bin', ENCRYPTED_MEDIA_MIME, signal, onProgress,
  )
  encryptedUploads.delete(blob)
  return { mediaId, mime, name, size: blob.size, videoEncryption }
}

export async function fetchMediaBlob(fetcher: () => Promise<Blob>, options?: MediaOptions) {
  const blob = await fetcher()
  if (options?.encryption === undefined) return blob
  return decryptMediaBlob(await blob.arrayBuffer(), options.encryption, options.mimeType ?? 'application/octet-stream')
}

export function useMediaUrl(
  roomId: string | undefined, mediaId: string | undefined, options?: MediaOptions, cache = false,
) {
  const { client, identity } = useChat()
  const { generation, device } = identity
  const encryption = options?.encryption
  const mimeType = options?.mimeType
  const maxBytes = options?.maxBytes
  const encryptionKey = encryption === undefined
    ? undefined : [encryption?.alg, encryption?.sha256_hex, encryption?.key_base64, encryption?.iv_base64]
  const key = roomId && mediaId ? JSON.stringify([generation, device, roomId, mediaId, encryptionKey, mimeType, maxBytes, cache]) : ''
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
    let pending = inflight.get(key)
    if (!existing && !pending) {
      const controller = new AbortController()
      const promise = fetchMediaBlob(
        () => client.fetchMedia(generation, roomId, mediaId, controller.signal, maxBytes), { encryption, mimeType },
      ).then((blob) => {
        controller.signal.throwIfAborted()
        const entry = { key, url: URL.createObjectURL(blob), bytes: blob.size,
          users: 0, cached: cache && blob.size <= MAX_CACHED_BYTES }
        liveUrls.add(entry)
        if (entry.cached) touch(key, entry)
        return entry
      }).finally(() => {
        if (inflight.get(key)?.controller === controller) inflight.delete(key)
      })
      pending = { controller, promise, users: 0 }
      inflight.set(key, pending)
    }

    if (pending) {
      clearTimeout(pending.cancelTimer)
      pending.users += 1
    }
    void (pending?.promise ?? Promise.resolve(existing!)).then((entry) => {
      retain(entry)
      if (cancelled && !entry.users && !entry.cached && !pending?.users) revoke(entry)
    }, () => {
      if (!cancelled) setLoaded({ key, error: true })
    })
    return () => {
      cancelled = true
      if (pending && --pending.users === 0 && inflight.get(key) === pending) {
        const request = pending
        const cancel = () => {
          if (request.users || inflight.get(key) !== request) return
          inflight.delete(key)
          request.controller.abort()
        }
        // A pending message changes rows when it receives its sequence. Share the preview across the remount.
        if (cache) request.cancelTimer = setTimeout(cancel, 100)
        else cancel()
      }
      if (retained) {
        retained.users -= 1
        if (!retained.cached && !retained.users) revoke(retained)
      }
    }
  }, [client, generation, roomId, mediaId, key, encryption, mimeType, maxBytes, cache])

  const entry = (loaded.key === key ? loaded.entry : undefined) ?? urlCache.get(key)
  const url = entry && liveUrls.has(entry) ? entry.url : ''
  const error = !url && loaded.key === key && Boolean(loaded.error)
  return { url, loading: Boolean(key && !url && !error), error }
}

export function useMediaPreview(roomId: string, media: MediaRef) {
  const ref = useRef<HTMLButtonElement>(null)
  const [visible, setVisible] = useState(false)
  const preview = media.preview
  useEffect(() => {
    const element = ref.current
    if (!element || !preview) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(element)
    return () => observer.disconnect()
  }, [preview])
  const result = useMediaUrl(roomId, visible ? preview?.mediaId : undefined, {
    encryption: preview?.encryption, mimeType: preview?.mime,
    maxBytes: preview && preview.size + (preview.encryption ? ENCRYPTED_MEDIA_OVERHEAD : 0),
  }, true)
  return { ref, ...result }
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
      const signal = new AbortController().signal
      const video = options?.video
      if (video?.videoEncryption) {
        const read = await videoRangeReader(client, identity.generation, roomId, video)
        const parts: ArrayBuffer[] = []
        for (let offset = 0; offset < video.size; offset += VIDEO_CHUNK_BYTES) {
          parts.push(await read(offset, Math.min(VIDEO_CHUNK_BYTES, video.size - offset), signal))
        }
        await downloadMedia(async () => new Blob(parts, { type: video.mime }), filename)
        return
      }
      await downloadMedia(
        () => client.fetchMedia(identity.generation, roomId, mediaId, signal),
        filename,
        options,
      )
    } catch {
      setFailed(mediaId)
    }
  }
  return { download, failed }
}
