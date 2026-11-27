import { useEffect, useRef, useState } from 'react'
import { MAX_VOICE_SECONDS, recordingMime, voiceCodec } from './voice-format'

const EMPTY_WAVE = Array.from({ length: 28 }, () => 0.14)

interface VoiceDraft {
  blob: Blob
  url: string
  codec: string
  duration: number
  waveform: number[]
}

type RecordingState =
  | { phase: 'idle' | 'requesting' | 'stopping' }
  | { phase: 'recording'; remaining: number; bars: number[] }
  | { phase: 'preview'; draft: VoiceDraft }

function normalizeWaveform(samples: number[]) {
  if (!samples.length) return EMPTY_WAVE
  return Array.from({ length: 32 }, (_, index) => {
    const start = Math.floor(index * samples.length / 32)
    const end = Math.max(start + 1, Math.floor((index + 1) * samples.length / 32))
    const span = samples.slice(start, end)
    return Number((span.reduce((sum, value) => sum + value, 0) / span.length).toFixed(2))
  })
}

export function useVoiceRecorder() {
  const [state, setState] = useState<RecordingState>({ phase: 'idle' })
  const [recordingError, setRecordingError] = useState('')
  const capture = useRef<{ cancel: () => void; stop: () => void } | null>(null)
  const draftUrl = useRef('')

  useEffect(() => () => {
    capture.current?.cancel()
    if (draftUrl.current) URL.revokeObjectURL(draftUrl.current)
  }, [])

  async function start() {
    if (capture.current || draftUrl.current) return
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setRecordingError('无法录音。请使用支持录音的浏览器，并通过 HTTPS 或 localhost 访问。')
      return
    }
    setRecordingError('')
    setState({ phase: 'requesting' })

    let stream: MediaStream | undefined
    let context: AudioContext | undefined
    let recorder: MediaRecorder | undefined
    let sampleTimer: number | undefined
    let limitTimer: number | undefined
    let startedAt = 0
    let duration = 0

    const release = () => {
      window.clearInterval(sampleTimer)
      window.clearTimeout(limitTimer)
      if (recorder) {
        recorder.ondataavailable = null
        recorder.onstop = null
        recorder.onerror = null
        if (recorder.state !== 'inactive') recorder.stop()
      }
      stream?.getTracks().forEach((track) => track.stop())
      if (context) void context.close().catch(() => {})
      if (capture.current === session) capture.current = null
    }
    const session = {
      cancel: release,
      stop: () => {
        if (recorder?.state !== 'recording') return
        duration = Math.min(MAX_VOICE_SECONDS, (performance.now() - startedAt) / 1000)
        recorder.stop()
        stream?.getTracks().forEach((track) => track.stop())
        window.clearInterval(sampleTimer)
        window.clearTimeout(limitTimer)
        setState({ phase: 'stopping' })
      },
    }
    capture.current = session

    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: { ideal: 1 } } })
      if (capture.current !== session) {
        release()
        return
      }
      const requestedMime = recordingMime()
      recorder = requestedMime ? new MediaRecorder(stream, { mimeType: requestedMime }) : new MediaRecorder(stream)
      const chunks: Blob[] = []
      const samples: number[] = []
      let bars = EMPTY_WAVE
      let analyser: AnalyserNode | undefined

      const AudioCtor = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (AudioCtor) {
        try {
          context = new AudioCtor()
          analyser = context.createAnalyser()
          analyser.fftSize = 256
          context.createMediaStreamSource(stream).connect(analyser)
          void context.resume().catch(() => {})
        } catch {
          analyser = undefined
        }
      }

      recorder.ondataavailable = ({ data }) => {
        if (data.size) chunks.push(data)
      }
      recorder.onerror = () => {
        release()
        setState({ phase: 'idle' })
        setRecordingError('录音中断，请重新录制。')
      }
      recorder.onstop = () => {
        const mime = recorder?.mimeType || chunks[0]?.type || requestedMime || 'audio'
        const blob = new Blob(chunks, { type: mime })
        const elapsed = duration || Math.min(MAX_VOICE_SECONDS, (performance.now() - startedAt) / 1000)
        release()
        if (!blob.size) {
          setState({ phase: 'idle' })
          setRecordingError('这段录音为空，请重新录制。')
          return
        }
        const url = URL.createObjectURL(blob)
        draftUrl.current = url
        setState({
          phase: 'preview',
          draft: { blob, url, codec: voiceCodec(mime), duration: elapsed, waveform: normalizeWaveform(samples) },
        })
      }

      const buffer = new Uint8Array(analyser?.fftSize ?? 0)
      recorder.start(250)
      startedAt = performance.now()
      setState({ phase: 'recording', remaining: MAX_VOICE_SECONDS, bars })
      sampleTimer = window.setInterval(() => {
        const elapsed = (performance.now() - startedAt) / 1000
        if (elapsed >= MAX_VOICE_SECONDS) {
          session.stop()
          return
        }
        if (analyser) {
          analyser.getByteTimeDomainData(buffer)
          const energy = buffer.reduce((sum, byte) => sum + ((byte - 128) / 128) ** 2, 0)
          const level = Math.min(1, Math.sqrt(energy / buffer.length) * 3.8 + 0.14)
          samples.push(level)
          bars = [...bars.slice(1), level]
        }
        setState({ phase: 'recording', remaining: Math.ceil(MAX_VOICE_SECONDS - elapsed), bars })
      }, 90)
      limitTimer = window.setTimeout(session.stop, MAX_VOICE_SECONDS * 1000)
    } catch {
      release()
      setState({ phase: 'idle' })
      setRecordingError('无法开始录音，请检查麦克风权限与设备。')
    }
  }

  function discard() {
    capture.current?.cancel()
    if (draftUrl.current) URL.revokeObjectURL(draftUrl.current)
    draftUrl.current = ''
    setRecordingError('')
    setState({ phase: 'idle' })
  }

  return { state, recordingError, start, stop: () => capture.current?.stop(), discard }
}
