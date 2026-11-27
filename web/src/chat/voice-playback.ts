import { claimVoicePlayback, releaseVoicePlayback } from './voice-focus'
import { db, markVoiceListened } from './storage'

export { pauseAllVoicePlayers } from './voice-focus'

type PlaybackPhase = 'loading' | 'playing' | 'paused' | 'ended' | 'error'
type PlaybackError = 'media' | 'format' | 'blocked'
const RATES = [1, 1.5, 2]

export interface VoiceSource {
  room: string
  key: string
  unheardSeq?: string
  mime: string
  duration: number
  fetch: (signal: AbortSignal) => Promise<Blob>
}

interface PlaybackSnapshot {
  phase: PlaybackPhase
  error?: PlaybackError
  elapsed: number
  duration: number
  started: boolean
}

interface Playback {
  source: VoiceSource
  state: PlaybackSnapshot
  controller: AbortController
  url?: string
  wasUnheard: boolean
  cue: number
}

type FindNext = (after: string, signal: AbortSignal) => Promise<VoiceSource | undefined>
let continuation: { room: string; findNext: FindNext } | undefined
let current: Playback | undefined
let audio: HTMLAudioElement | undefined
let rate = RATES[0]
const listeners = new Set<() => void>()

function publish(playback: Playback, patch: Partial<PlaybackSnapshot>) {
  playback.state = { ...playback.state, ...patch }
  notify()
}

function notify() {
  listeners.forEach((listener) => listener())
}

export function subscribeVoicePlayback(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function voicePlaybackSnapshot(key: string) {
  return current?.source.key === key ? current.state : undefined
}

export function voicePlaybackRate() {
  return rate
}

export function cycleVoicePlaybackRate() {
  rate = RATES[(RATES.indexOf(rate) + 1) % RATES.length]
  if (audio) audio.playbackRate = rate
  notify()
}

function clearPlayback() {
  const playback = current
  if (!playback) return
  current = undefined
  playback.controller.abort()
  if (audio) {
    audio.onplaying = null
    audio.onpause = null
    audio.ontimeupdate = null
    audio.onloadedmetadata = null
    audio.onended = null
    audio.onerror = null
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
  }
  if (playback.url) URL.revokeObjectURL(playback.url)
  releaseVoicePlayback(pausePlayback)
  notify()
}

function pausePlayback() {
  if (current?.state.phase === 'loading' || current?.state.phase === 'ended') {
    clearPlayback()
  } else if (current?.state.phase === 'playing') {
    audio?.pause()
    publish(current, { phase: 'paused' })
  }
  releaseVoicePlayback(pausePlayback)
}

export function bindVoiceContinuation(room: string, findNext: FindNext) {
  const binding = { room, findNext }
  continuation = binding
  return () => {
    if (continuation !== binding) return
    continuation = undefined
    if (current?.source.room === room) clearPlayback()
  }
}

export function seekVoicePlayback(key: string, ratio: number) {
  const playback = current
  if (!playback || !audio || playback.source.key !== key) return
  playback.cue = ratio
  if (audio.readyState >= 1) {
    audio.currentTime = ratio * playback.state.duration
    playback.cue = 0
  }
  publish(playback, { elapsed: ratio * playback.state.duration })
}

async function tryPlay(playback: Playback, player: HTMLAudioElement) {
  try {
    await player.play()
  } catch (error) {
    if (current !== playback) return
    if (!(error instanceof DOMException && error.name === 'NotAllowedError')) throw error
    releaseVoicePlayback(pausePlayback)
    publish(playback, { phase: 'paused', error: 'blocked' })
  }
}

async function continueAfter(playback: Playback) {
  const binding = continuation
  const { room, unheardSeq } = playback.source
  if (playback.wasUnheard && unheardSeq && binding?.room === room) {
    const next = await binding.findNext(unheardSeq, playback.controller.signal).catch(() => undefined)
    if (current !== playback || playback.state.phase !== 'ended') return
    if (next && continuation === binding) {
      void toggleVoicePlayback(next)
      return
    }
  }
  releaseVoicePlayback(pausePlayback)
}

function setSource(playback: Playback, player: HTMLAudioElement, blob: Blob) {
  if (playback.url) URL.revokeObjectURL(playback.url)
  playback.url = URL.createObjectURL(blob)
  player.src = playback.url
  player.playbackRate = rate
}

async function startVoice(playback: Playback, player: HTMLAudioElement) {
  const { source, controller } = playback
  const { signal } = controller
  let blob: Blob
  try {
    const [media, wasUnheard] = await Promise.all([
      source.fetch(signal),
      source.unheardSeq
        ? db.listenedVoices.get([source.room, source.unheardSeq]).then((row) => !row).catch(() => false)
        : false,
    ])
    blob = media
    playback.wasUnheard = wasUnheard
  } catch {
    if (current === playback) {
      releaseVoicePlayback(pausePlayback)
      publish(playback, { phase: 'error', error: 'media' })
    }
    return
  }
  if (signal.aborted) return

  player.onplaying = () => {
    if (current !== playback || player.paused) return
    if (!playback.state.started && source.unheardSeq && playback.wasUnheard) {
      void markVoiceListened(source.room, source.unheardSeq).catch(() => {})
    }
    publish(playback, { phase: 'playing', started: true, error: undefined })
  }
  player.onpause = () => {
    if (current !== playback || !player.paused || player.ended || playback.state.phase !== 'playing') return
    releaseVoicePlayback(pausePlayback)
    publish(playback, { phase: 'paused' })
  }
  player.ontimeupdate = () => {
    if (current === playback && playback.state.phase !== 'ended') publish(playback, { elapsed: player.currentTime })
  }
  player.onloadedmetadata = () => {
    if (current !== playback) return
    const duration = Number.isFinite(player.duration) && player.duration > 0 ? player.duration : source.duration
    if (playback.cue) {
      player.currentTime = duration * playback.cue
      playback.cue = 0
    }
    publish(playback, { duration, elapsed: player.currentTime })
  }
  player.onended = () => {
    if (current !== playback || playback.state.phase !== 'playing') return
    publish(playback, { phase: 'ended', elapsed: 0 })
    void continueAfter(playback)
  }
  const showFormatError = () => {
    if (current !== playback || playback.state.phase === 'error') return
    releaseVoicePlayback(pausePlayback)
    publish(playback, { phase: 'error', error: 'format' })
  }
  player.onerror = () => {
    if (playback.state.phase !== 'loading') showFormatError()
  }

  try {
    if (player.canPlayType(source.mime)) {
      setSource(playback, player, blob)
      await tryPlay(playback, player)
      return
    }
  } catch {
    if (signal.aborted) return
  }

  try {
    const { decodeVoiceForPlayback } = await import('./voice-decoder')
    if (signal.aborted) return
    const decoded = await decodeVoiceForPlayback(blob, source.mime)
    if (signal.aborted) return
    setSource(playback, player, decoded)
    await tryPlay(playback, player)
  } catch {
    if (!signal.aborted) showFormatError()
  }
}

export async function toggleVoicePlayback(source: VoiceSource, cue = 0) {
  if (current?.source.key === source.key) {
    if (current.state.phase === 'playing' || current.state.phase === 'loading') {
      pausePlayback()
      return
    }
    if (current.state.phase === 'paused' && audio) {
      const playback = current
      claimVoicePlayback(pausePlayback)
      publish(playback, { phase: 'loading', error: undefined })
      try {
        await tryPlay(playback, audio)
      } catch {
        if (current !== playback) return
        releaseVoicePlayback(pausePlayback)
        publish(playback, { phase: 'error', error: 'format' })
      }
      return
    }
  }

  clearPlayback()
  claimVoicePlayback(pausePlayback)
  const playback: Playback = {
    source,
    controller: new AbortController(),
    state: { phase: 'loading', elapsed: cue * source.duration, duration: source.duration, started: false },
    wasUnheard: false,
    cue,
  }
  current = playback
  audio ??= new Audio()
  notify()
  await startVoice(playback, audio)
}
