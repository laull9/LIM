import { LimError } from './protocol'

export const GRPC_WEB = 'application/grpc-web+proto'
const MAX_REPLY_BYTES = 2 * 1024 * 1024 + 256 * 1024 + 1024

export function encodeGrpcMessage(bytes: Uint8Array) {
  const frame = new Uint8Array(5 + bytes.length)
  new DataView(frame.buffer).setUint32(1, bytes.length)
  frame.set(bytes, 5)
  return frame
}

async function readBounded(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_REPLY_BYTES) throw new LimError('invalid_response')
      chunks.push(value)
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
  if (chunks.length === 1) return new Uint8Array(chunks[0])
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

const statusCodes: Record<string, string> = {
  '4': 'temporarily_unavailable', '8': 'overloaded', '12': 'unsupported_endpoint',
  '14': 'temporarily_unavailable', '16': 'unauthenticated',
}

export async function decodeGrpcReply(response: Response, signal: AbortSignal) {
  const mime = response.headers.get('Content-Type')?.split(';')[0].trim()
  if (mime === 'text/html') throw new LimError('unsupported_endpoint')
  if (mime !== GRPC_WEB && mime !== 'application/grpc-web') throw new LimError('invalid_response')
  if (!response.body) throw new LimError('invalid_response')

  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = await readBounded(response.body)
  } catch (error) {
    if (signal.aborted || error instanceof LimError) throw error
    throw new LimError('network', true)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let payload: Uint8Array<ArrayBuffer> | undefined
  let compressed = false
  let trailers: Headers | undefined
  for (let offset = 0; offset < bytes.length;) {
    if (trailers || offset + 5 > bytes.length) throw new LimError('invalid_response')
    const type = view.getUint8(offset)
    const end = offset + 5 + view.getUint32(offset + 1)
    if (end > bytes.length) throw new LimError('invalid_response')
    const data = bytes.subarray(offset + 5, end)
    if ((type === 0 || type === 1) && !payload) {
      payload = data
      compressed = type === 1
    } else if (type === 0x80 && data.byteLength <= 1024) {
      trailers = new Headers()
      for (const line of new TextDecoder().decode(data).split('\r\n').filter(Boolean)) {
        const sep = line.indexOf(':')
        const name = line.slice(0, sep).toLowerCase()
        if (sep < 1 || !/^[a-z0-9-]+$/.test(name) || trailers.has(name) || /[\r\n\0]/.test(line)) {
          throw new LimError('invalid_response')
        }
        trailers.set(name, line.slice(sep + 1).trim())
      }
    } else {
      throw new LimError('invalid_response')
    }
    offset = end
  }
  const metadata = trailers ?? response.headers
  const status = metadata.get('grpc-status') ?? ''
  if (!/^(?:[0-9]|1[0-6])$/.test(status)) throw new LimError('invalid_response')
  if (status !== '0') {
    const defaultKind = statusCodes[status] ?? 'invalid_response'
    const kind = status === '12' ? defaultKind : metadata.get('lim-code') ?? defaultKind
    const retryable = metadata.get('lim-retryable') === '1' || ['4', '14'].includes(status)
    const seq = metadata.get('lim-sequence') ?? undefined
    throw new LimError(kind, retryable, seq)
  }
  if (!payload || !trailers) throw new LimError('invalid_response')
  if (!compressed) return payload
  if (response.headers.get('grpc-encoding') !== 'gzip' || typeof DecompressionStream === 'undefined') {
    throw new LimError('invalid_response')
  }
  try {
    return await readBounded(new Blob([payload]).stream().pipeThrough(new DecompressionStream('gzip')))
  } catch {
    throw new LimError('invalid_response')
  }
}

export function encodeRpcId(id: string) {
  const hex = id.replaceAll('-', '')
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new LimError('invalid_argument')
  return Uint8Array.from({ length: 16 }, (_, index) => Number.parseInt(hex.slice(2 * index, 2 * index + 2), 16))
}

export function decodeRpcId(id: Uint8Array) {
  if (id.length !== 16) throw new LimError('invalid_response')
  const hex = Array.from(id, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
