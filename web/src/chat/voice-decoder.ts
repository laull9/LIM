function pcmWave({ channelData, sampleRate }: { channelData: Float32Array[]; sampleRate: number }) {
  const channels = channelData.length
  const frames = channelData[0]?.length ?? 0
  if (!frames || !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000
    || channels < 1 || channels > 8 || frames > sampleRate * 65
    || channelData.some((channel) => channel.length !== frames)) {
    throw new Error('无效的语音解码输出')
  }

  const blockSize = channels * 2
  const size = frames * blockSize
  const bytes = new ArrayBuffer(44 + size)
  const view = new DataView(bytes)
  view.setUint32(0, 0x52494646) // RIFF
  view.setUint32(4, 36 + size, true)
  view.setUint32(8, 0x57415645) // WAVE
  view.setUint32(12, 0x666d7420) // fmt
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockSize, true)
  view.setUint16(32, blockSize, true)
  view.setUint16(34, 16, true)
  view.setUint32(36, 0x64617461) // data
  view.setUint32(40, size, true)

  let offset = 44
  for (let frame = 0; frame < frames; frame += 1) {
    for (const channel of channelData) {
      const sample = Math.max(-1, Math.min(1, channel[frame]))
      view.setInt16(offset, Math.round(sample * (sample < 0 ? 32768 : 32767)), true)
      offset += 2
    }
  }
  return new Blob([bytes], { type: 'audio/wav' })
}

export async function decodeVoiceForPlayback(blob: Blob, mime: string) {
  const container = mime.split(';', 1)[0].trim().toLowerCase()
  if (container !== 'audio/ogg' && container !== 'audio/webm') throw new Error('没有适用的语音解码器')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const { default: decode } = container === 'audio/ogg'
    ? await import('@audio/decode-opus') : await import('@audio/decode-webm')
  return pcmWave(await decode(bytes))
}
