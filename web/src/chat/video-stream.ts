import type { MediaRef } from './rich-message'
import { MAX_MEDIA_BYTES, type LimClient } from './protocol'
import { decryptedVideoReader, videoCipherSize, VIDEO_CHUNK_BYTES, type VideoRangeReader } from './video-crypto'

export async function videoRangeReader(client: LimClient, generation: string, roomId: string, media: MediaRef) {
  if (!Number.isSafeInteger(media.size) || media.size < 1 || media.size > MAX_MEDIA_BYTES || media.encryption) {
    throw new Error('此视频需要先下载才能播放。')
  }
  const size = media.videoEncryption ? videoCipherSize(media.size) : media.size
  const read: VideoRangeReader = (offset, length, signal) =>
    client.fetchMediaRange(generation, roomId, media.mediaId, offset, length, size, signal)
  return media.videoEncryption ? decryptedVideoReader(media.videoEncryption, media.size, read) : read
}

async function activateWorker(signal: AbortSignal) {
  const workers = navigator.serviceWorker
  if (!workers) throw new Error('此浏览器需要下载视频后播放。')
  await workers.register('/lim-media-sw.js')
  signal.throwIfAborted()
  if (!workers.controller) {
    const ready = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    await new Promise<void>((resolve, reject) => {
      ready.throwIfAborted()
      workers.addEventListener('controllerchange', () => resolve(), { once: true, signal: ready })
      ready.addEventListener('abort', () => reject(ready.reason), { once: true })
    })
  }
  return workers
}

export async function openVideoStream(
  client: LimClient, generation: string, roomId: string, media: MediaRef, signal: AbortSignal,
) {
  const [workers, read] = await Promise.all([
    activateWorker(signal), videoRangeReader(client, generation, roomId, media),
  ])
  signal.throwIfAborted()
  const id = crypto.randomUUID()
  workers.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== workers.controller || event.data?.type !== 'lim-video-open' || event.data.id !== id) return
    const port = event.ports[0]
    if (!port) return
    const active = new AbortController()
    const close = () => {
      signal.removeEventListener('abort', close)
      active.abort()
      port.close()
    }
    signal.addEventListener('abort', close, { once: true })
    let reading = false
    port.onmessage = async ({ data }) => {
      if (data?.type === 'close') {
        close()
        return
      }
      const { offset, length } = data ?? {}
      try {
        if (reading || data?.type !== 'read' || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
          || offset < 0 || length < 1 || length > VIDEO_CHUNK_BYTES || offset + length > media.size) {
          throw new Error('Invalid video range')
        }
        reading = true
        const bytes = await read(offset, length, active.signal)
        if (!active.signal.aborted) port.postMessage(bytes, [bytes])
      } catch {
        if (!active.signal.aborted) port.postMessage({ type: 'error' })
        close()
      } finally {
        reading = false
      }
    }
    const mime = /^video\/[\w.+-]+$/.test(media.mime) ? media.mime : 'video/mp4'
    port.postMessage({ size: media.size, mime })
  }, { signal })
  return `/__lim_video/${id}`
}
