import { describe, expect, it } from 'vitest'
import { decryptedVideoReader, encryptVideo, VIDEO_CHUNK_BYTES, videoCipherSize } from './video-crypto'

describe('seekable encrypted video', () => {
  it('authenticates the requested records without reading the rest of the video', async () => {
    const size = 3 * VIDEO_CHUNK_BYTES + 31
    const input = Uint8Array.from({ length: size }, (_, index) => (index ^ (index >>> 16)) & 255)
    const signal = new AbortController().signal
    const { ciphertext, encryption } = await encryptVideo(new Blob([input]), signal)
    expect(ciphertext.size).toBe(videoCipherSize(size))

    const ranges: [number, number][] = []
    const read = await decryptedVideoReader(encryption, size, (offset, length) => {
      ranges.push([offset, length])
      return ciphertext.slice(offset, offset + length).arrayBuffer()
    })
    const offset = 2 * VIDEO_CHUNK_BYTES - 8
    expect(new Uint8Array(await read(offset, 32, signal))).toEqual(input.slice(offset, offset + 32))
    expect(ranges).toEqual([[VIDEO_CHUNK_BYTES + 16, VIDEO_CHUNK_BYTES + 16],
      [2 * (VIDEO_CHUNK_BYTES + 16), VIDEO_CHUNK_BYTES + 16]])
    expect(new Uint8Array(await read(size - 31, 31, signal))).toEqual(input.slice(-31))
  })

  it('rejects a valid record substituted at a different offset and propagates cancellation', async () => {
    const size = 2 * VIDEO_CHUNK_BYTES
    const controller = new AbortController()
    const { ciphertext, encryption } = await encryptVideo(new Blob([new Uint8Array(size)]), controller.signal)
    const read = await decryptedVideoReader(encryption, size,
      () => ciphertext.slice(0, VIDEO_CHUNK_BYTES + 16).arrayBuffer())
    await expect(read(VIDEO_CHUNK_BYTES, 32, controller.signal)).rejects.toThrow()
    controller.abort(new Error('video closed'))
    await expect(read(0, 32, controller.signal)).rejects.toThrow('video closed')
  })
})
