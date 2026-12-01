/* global clients, skipWaiting */

const ROUTE = /^\/__lim_video\/([0-9a-f-]{36})$/
const CHUNK_BYTES = 256 * 1024

self.addEventListener('install', (event) => event.waitUntil(skipWaiting()))
self.addEventListener('activate', (event) => event.waitUntil(clients.claim()))

function parseRange(header, size) {
  if (!header) return [0, size - 1]
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2])) return undefined
  const first = Number(match[1])
  const last = Number(match[2])
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return undefined
  if (!match[1]) return last > 0 ? [Math.max(0, size - last), size - 1] : undefined
  if (first >= size || (match[2] && first > last)) return undefined
  return [first, match[2] ? Math.min(last, size - 1) : size - 1]
}

async function streamVideo(request, clientId, id) {
  const client = await clients.get(clientId)
  if (!client || request.method !== 'GET') return new Response(null, { status: 404 })
  const { port1: port, port2: peer } = new MessageChannel()
  let closed = false
  let pending
  const close = () => {
    if (closed) return
    closed = true
    request.signal.removeEventListener('abort', close)
    pending?.(new Error('Playback ended'))
    port.postMessage({ type: 'close' })
    port.close()
  }
  request.signal.addEventListener('abort', close, { once: true })

  function receive(send) {
    return new Promise((resolve, reject) => {
      if (closed || request.signal.aborted) {
        reject(new Error('Playback ended'))
        return
      }
      const timer = setTimeout(() => pending(new Error('Playback read timed out')), 65_000)
      pending = (error, value) => {
        clearTimeout(timer)
        port.onmessage = null
        pending = undefined
        if (error) reject(error)
        else resolve(value)
      }
      port.onmessage = ({ data }) => {
        if (data?.type === 'error') pending(new Error('Video is unavailable'))
        else pending(undefined, data)
      }
      try {
        send()
      } catch (error) {
        pending(error)
      }
    })
  }

  try {
    const { size, mime } = await receive(() => client.postMessage({ type: 'lim-video-open', id }, [peer]))
    if (!Number.isSafeInteger(size) || size < 1 || !/^video\/[\w.+-]+$/.test(mime)) {
      throw new Error('Invalid video metadata')
    }
    const headers = new Headers({
      'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Content-Type': mime,
      'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff',
    })
    const header = request.headers.get('Range')
    const range = parseRange(header, size)
    if (!range) {
      headers.set('Content-Range', `bytes */${size}`)
      close()
      return new Response(null, { headers, status: 416 })
    }
    const [start, end] = range
    let cursor = start
    headers.set('Content-Length', String(end - start + 1))
    if (header) headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const length = Math.min(end - cursor + 1, CHUNK_BYTES - (cursor % CHUNK_BYTES))
          const bytes = await receive(() => port.postMessage({ type: 'read', offset: cursor, length }))
          if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== length) throw new Error('Invalid video chunk')
          controller.enqueue(new Uint8Array(bytes))
          cursor += length
          if (cursor > end) {
            controller.close()
            close()
          }
        } catch (error) {
          controller.error(error)
          close()
        }
      },
      cancel: close,
    }, { highWaterMark: 0 })
    return new Response(body, { headers, status: header ? 206 : 200 })
  } catch {
    close()
    return new Response(null, { status: 404 })
  }
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  const id = url.origin === self.location.origin && ROUTE.exec(url.pathname)?.[1]
  if (id) event.respondWith(streamVideo(event.request, event.clientId, id))
})
