const RECORDING_MIMES = [
  'audio/ogg;codecs=opus',
  'audio/webm;codecs=opus',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/webm',
  'audio/mp4',
]

export const MAX_VOICE_SECONDS = 60

export function recordingMime() {
  return RECORDING_MIMES.find((mime) => MediaRecorder.isTypeSupported(mime))
}

export function voiceCodec(mime: string) {
  if (/\bopus\b/i.test(mime)) return 'opus'
  if (/\b(mp4a|aac)\b/i.test(mime)) return 'aac'
  return 'audio'
}

export function voiceExtension(mime: string) {
  const container = mime.split(';', 1)[0].trim().toLowerCase()
  if (container === 'audio/mp4') return 'm4a'
  if (container === 'audio/ogg') return 'ogg'
  if (container === 'audio/webm') return 'webm'
  if (container === 'audio/wav') return 'wav'
  if (container === 'audio/mpeg') return 'mp3'
  if (container === 'audio/aac') return 'aac'
  return 'audio'
}
