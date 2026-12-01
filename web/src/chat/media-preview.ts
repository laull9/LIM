const PREVIEW_EDGE = 512
export const MEDIA_PREVIEW_BYTES = 64 * 1024

async function encodePreview(source: CanvasImageSource, width: number, height: number, signal: AbortSignal) {
  if (!width || !height) return undefined
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  if (!context) return undefined
  for (const edge of [PREVIEW_EDGE, 384, 256]) {
    signal.throwIfAborted()
    const scale = Math.min(1, edge / Math.max(width, height))
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    context.drawImage(source, 0, 0, canvas.width, canvas.height)
    for (const quality of [0.78, 0.55]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', quality))
      signal.throwIfAborted()
      if (blob && blob.size <= MEDIA_PREVIEW_BYTES) {
        return { blob, width: canvas.width, height: canvas.height }
      }
    }
  }
  return undefined
}

async function imagePreview(blob: Blob, signal: AbortSignal) {
  const bitmap = await createImageBitmap(blob)
  try {
    return await encodePreview(bitmap, bitmap.width, bitmap.height, signal)
  } finally {
    bitmap.close()
  }
}

async function videoPoster(blob: Blob, signal: AbortSignal) {
  const video = document.createElement('video')
  const url = URL.createObjectURL(blob)
  try {
    const ready = AbortSignal.any([signal, AbortSignal.timeout(2500)])
    await new Promise<void>((resolve, reject) => {
      ready.throwIfAborted()
      video.addEventListener('loadeddata', () => resolve(), { once: true, signal: ready })
      video.addEventListener('error', () => reject(new Error('Cannot decode poster')), { once: true, signal: ready })
      ready.addEventListener('abort', () => reject(ready.reason), { once: true })
      video.muted = true
      video.preload = 'auto'
      video.src = url
    })
    return await encodePreview(video, video.videoWidth, video.videoHeight, signal)
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}

export async function makeMediaPreview(blob: Blob, kind: 'image' | 'video', signal: AbortSignal) {
  try {
    return await (kind === 'image' ? imagePreview(blob, signal) : videoPoster(blob, signal))
  } catch {
    // A browser can forward a file whose codec it cannot decode locally.
    signal.throwIfAborted()
    return undefined
  }
}
