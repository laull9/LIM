import { explain, LimError } from './protocol'
import type { Conversation } from './protocol'
import type { CallRecord } from './rich-message'
import { pauseAllVoicePlayers } from './voice-focus'
import type { CallSignal, OutgoingCallSignal } from './ws'

export const CALL_RING_TIMEOUT = 45_000
const CONNECT_TIMEOUT = 25_000
const MAX_ICE_CANDIDATES = 128

type Phase = 'outgoing' | 'incoming' | 'connecting' | 'active'
type Invite = Extract<CallSignal, { type: 'call.invite' }>
type HangupReason = Extract<CallSignal, { type: 'call.hangup' }>['reason']
type SignalBody<T = OutgoingCallSignal> = T extends OutgoingCallSignal
  ? Omit<T, 'v' | 'call_id' | 'conversation_id'> : never
type OutputAudio = HTMLAudioElement & { setSinkId?: (deviceId: string) => Promise<void> }

interface CallInfo {
  id: string
  roomId: string
  peerAccount?: string
  direction: 'outgoing' | 'incoming'
  ringing: boolean
  muted: boolean
  startedAt?: number
  inputId: string
  outputId: string
  playbackBlocked: boolean
  issue?: string
}

export type CallSnapshot =
  | { phase: 'idle' }
  | (CallInfo & { phase: Phase })
  | (CallInfo & { phase: 'ended'; outcome: CallRecord['outcome'] })

interface CallTransport {
  online: () => boolean
  send: (frame: OutgoingCallSignal) => boolean
  record: (roomId: string, record: CallRecord) => Promise<void>
}

interface CallOptions {
  deviceId: string
  iceServers: (signal: AbortSignal) => Promise<RTCIceServer[]>
  peerConnection?: (config: RTCConfiguration) => RTCPeerConnection
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  enumerateDevices?: () => Promise<MediaDeviceInfo[]>
  createAudio?: () => OutputAudio
  createAudioContext?: () => AudioContext
}

interface Meter {
  source: MediaStreamAudioSourceNode
  analyser: AnalyserNode
  samples: Float32Array<ArrayBuffer>
}

interface Session {
  info: CallInfo
  phase: Phase
  abort: AbortController
  timer?: ReturnType<typeof setTimeout>
  disconnectTimer?: ReturnType<typeof setTimeout>
  invite?: Invite
  targetDevice?: string
  signaled: boolean
  accepted: boolean
  remoteReady: boolean
  localIce: RTCIceCandidateInit[]
  remoteIce: RTCIceCandidateInit[]
  pc?: RTCPeerConnection
  stream?: MediaStream
  remoteStream?: MediaStream
  sender?: RTCRtpSender
  audio?: OutputAudio
  audioContext?: AudioContext
  ringtone?: OscillatorNode
  micMeter?: Meter
  remoteMeter?: Meter
  inputSwitching?: boolean
}

function stopTracks(stream?: MediaStream) {
  stream?.getTracks().forEach((track) => track.stop())
}

function microphoneError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return '麦克风权限受限，请在浏览器中允许麦克风。'
    }
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
      return '找不到所选麦克风，请检查音频设备。'
    }
    if (error.name === 'NotReadableError') return '无法访问麦克风，请检查设备是否被占用。'
  }
  return error instanceof LimError ? explain(error) : '语音连接失败，请重试。'
}

function outcomeFor(reason: HangupReason, startedAt: number | undefined): CallRecord['outcome'] {
  if (reason === 'timeout') return 'missed'
  if (reason === 'cancel') return 'canceled'
  return reason === 'normal' && startedAt !== undefined ? 'completed' : 'failed'
}

function level(meter?: Meter) {
  if (!meter) return 0
  meter.analyser.getFloatTimeDomainData(meter.samples)
  const power = meter.samples.reduce((sum, sample) => sum + sample * sample, 0)
  return Math.min(1, Math.sqrt(power / meter.samples.length) * 5)
}

export class CallController {
  readonly #options: CallOptions
  readonly #listeners = new Set<() => void>()
  #transport?: CallTransport
  #session?: Session
  #snapshot: CallSnapshot = { phase: 'idle' }

  constructor(options: CallOptions) {
    this.#options = options
  }

  bindTransport(transport: CallTransport) {
    this.#transport = transport
    return () => {
      this.#transport = undefined
      this.reset()
    }
  }

  getSnapshot = () => this.#snapshot

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  #publish(snapshot: CallSnapshot) {
    this.#snapshot = snapshot
    this.#listeners.forEach((listener) => listener())
  }

  #update(session: Session, phase = session.phase, info: Partial<CallInfo> = {}) {
    if (this.#session !== session) return
    session.phase = phase
    session.info = { ...session.info, ...info }
    this.#publish({ ...session.info, phase })
  }

  #begin(id: string, roomId: string, direction: CallInfo['direction'], peerAccount?: string, invite?: Invite) {
    const session: Session = {
      info: { id, roomId, direction, peerAccount, muted: false, ringing: direction === 'incoming',
        inputId: '', outputId: '', playbackBlocked: false },
      phase: direction, abort: new AbortController(), invite,
      targetDevice: invite?.from_device, signaled: direction === 'incoming', accepted: false,
      remoteReady: false, localIce: [], remoteIce: [],
    }
    this.#session = session
    pauseAllVoicePlayers()
    this.#update(session)
    return session
  }

  #send(session: Session, body: SignalBody) {
    const directed = body.type === 'call.ringing' || body.type === 'call.accept' || body.type === 'call.ice'
    const target = directed ? { target_device: session.targetDevice } : {}
    return this.#transport?.send({ v: 1, call_id: session.info.id, conversation_id: session.info.roomId, ...target, ...body }) ?? false
  }

  #deadline(session: Session, ms: number, expire: () => void) {
    clearTimeout(session.timer)
    session.timer = setTimeout(() => {
      if (this.#session === session) expire()
    }, ms)
  }

  async startCall(conversation: Conversation, peerAccount?: string) {
    if (this.#session || !this.#transport?.online() || conversation.kind !== 'direct') return false
    const session = this.#begin(crypto.randomUUID(), conversation.conversation_id, 'outgoing', peerAccount)
    this.#deadline(session, CALL_RING_TIMEOUT, () =>
      this.#end(session, 'failed', true, '准备通话超时，请检查麦克风权限。'))
    this.#audioContext(session)
    try {
      const pc = await this.#prepare(session)
      const offer = await pc.createOffer()
      session.abort.signal.throwIfAborted()
      await pc.setLocalDescription(offer)
      session.abort.signal.throwIfAborted()
      const sdp = pc.localDescription?.sdp
      if (!sdp) throw new Error('Missing local offer')
      session.signaled = true
      if (!this.#send(session, { type: 'call.invite', media: 'audio', sdp,
        mls_epoch: conversation.profile === 'mls' ? conversation.epoch : undefined })) {
        session.signaled = false
        throw new Error('Signaling unavailable')
      }
      if (session.phase === 'outgoing') {
        this.#deadline(session, CALL_RING_TIMEOUT, () => this.hangup('timeout'))
      }
      return true
    } catch (error) {
      this.#fail(session, error)
      return false
    }
  }

  async acceptCall() {
    const session = this.#session
    if (session?.phase !== 'incoming' || !session.invite) return
    this.#stopRingtone(session)
    this.#update(session, 'connecting', { ringing: false })
    this.#audioContext(session)
    try {
      const pc = await this.#prepare(session)
      await this.#setRemote(session, pc, { type: 'offer', sdp: session.invite.sdp })
      const answer = await pc.createAnswer()
      session.abort.signal.throwIfAborted()
      await pc.setLocalDescription(answer)
      session.abort.signal.throwIfAborted()
      const sdp = pc.localDescription?.sdp
      if (!sdp) throw new Error('Missing local answer')
      if (!this.#send(session, { type: 'call.accept', sdp, device_id: this.#options.deviceId })) {
        throw new Error('Signaling unavailable')
      }
      session.accepted = true
      this.#deadline(session, CONNECT_TIMEOUT, () => this.hangup('failed'))
      this.#flushLocalIce(session)
      this.#monitorConnection(session, pc)
    } catch (error) {
      this.#fail(session, error)
    }
  }

  async receive(frame: CallSignal) {
    if ('target_device' in frame && frame.target_device && frame.target_device !== this.#options.deviceId) return
    const session = this.#session
    if (frame.type === 'call.invite') {
      if (frame.from_device === this.#options.deviceId) return
      if (session) {
        if (session.info.id !== frame.call_id) {
          this.#transport?.send({ v: 1, type: 'call.reject', call_id: frame.call_id,
            conversation_id: frame.conversation_id, reason: 'busy' })
        }
        return
      }
      const incoming = this.#begin(frame.call_id, frame.conversation_id, 'incoming', frame.from_account, frame)
      this.#deadline(incoming, CALL_RING_TIMEOUT, () => this.#end(incoming, 'missed', false))
      if (!this.#send(incoming, { type: 'call.ringing', device_id: this.#options.deviceId })) {
        this.#end(incoming, 'failed', false, '实时连接已断开。')
      } else {
        this.#startRingtone(incoming)
      }
      return
    }
    if (!session || session.info.id !== frame.call_id || session.info.roomId !== frame.conversation_id) return

    switch (frame.type) {
      case 'call.ringing':
        if (session.phase === 'outgoing') this.#update(session, 'outgoing', { ringing: true })
        break
      case 'call.accept':
        if (session.phase !== 'outgoing' || !session.pc || !session.signaled || frame.device_id === this.#options.deviceId) return
        session.targetDevice = frame.device_id
        session.accepted = true
        this.#update(session, 'connecting', { ringing: false })
        this.#deadline(session, CONNECT_TIMEOUT, () => this.hangup('failed'))
        try {
          await this.#setRemote(session, session.pc, { type: 'answer', sdp: frame.sdp })
          this.#flushLocalIce(session)
          this.#monitorConnection(session, session.pc)
        } catch (error) {
          this.#fail(session, error)
        }
        break
      case 'call.answered_elsewhere':
        // The server excludes the winning connection, even when both tabs share a device ID.
        if (session.info.direction === 'incoming') this.reset()
        break
      case 'call.reject':
        if (session.phase === 'outgoing') {
          // A server policy rejection never rings. For a ringing call, the declining device saves the record.
          const persist = frame.reason === 'busy' || !session.info.ringing
          this.#end(session, frame.reason === 'busy' ? 'failed' : 'declined', persist,
            frame.reason === 'busy' ? '对方正在通话。' : undefined)
        } else if (session.info.direction === 'incoming' && !session.accepted) {
          this.reset()
        }
        break
      case 'call.ice':
        await this.#receiveIce(session, frame.candidate)
        break
      case 'call.hangup':
        this.#end(session, outcomeFor(frame.reason, session.info.startedAt),
          frame.reason === 'timeout' && session.info.direction === 'outgoing')
        break
    }
  }

  rejectCall() {
    const session = this.#session
    if (!session || session.phase !== 'incoming') return
    const sent = this.#send(session, { type: 'call.reject', reason: 'declined' })
    this.#end(session, 'declined', sent)
  }

  hangup(reason?: HangupReason) {
    const session = this.#session
    if (!session) return
    const endReason = reason ?? (session.info.direction === 'outgoing' && !session.accepted ? 'cancel' : 'normal')
    if (session.signaled) this.#send(session, { type: 'call.hangup', reason: endReason })
    this.#end(session, outcomeFor(endReason, session.info.startedAt), true)
  }

  signalingLost() {
    const session = this.#session
    if (session && session.phase !== 'active') {
      this.#end(session, 'failed', session.info.direction === 'outgoing', '实时连接已断开。')
    }
  }

  signalingError(callId: string, error: LimError) {
    const session = this.#session
    if (session?.info.id !== callId) return
    if (session.phase === 'outgoing' || session.phase === 'connecting') {
      this.#end(session, 'failed', session.info.direction === 'outgoing', explain(error))
    } else {
      this.#update(session, session.phase, { issue: explain(error) })
    }
  }

  reset() {
    const session = this.#session
    if (session) this.#release(session)
    this.#publish({ phase: 'idle' })
  }

  #end(session: Session, outcome: CallRecord['outcome'], persist: boolean, issue?: string) {
    if (this.#session !== session) return
    const duration = session.info.startedAt === undefined ? 0
      : Math.max(0, Math.floor((performance.now() - session.info.startedAt) / 1000))
    this.#release(session)
    const snapshot: CallSnapshot = { ...session.info, phase: 'ended', outcome, issue, ringing: false }
    this.#publish(snapshot)
    if (persist) {
      void this.#transport?.record(session.info.roomId, {
        callId: session.info.id, media: 'audio', outcome, duration,
      }).catch(() => {
        if (this.#snapshot === snapshot) this.#publish({ ...snapshot, issue: [issue, '无法保存通话记录。'].filter(Boolean).join(' ') })
      })
    }
  }

  #fail(session: Session, error: unknown) {
    if (this.#session !== session) return
    const persist = session.info.direction === 'outgoing' || session.signaled
    if (session.signaled) this.#send(session, { type: 'call.hangup', reason: 'failed' })
    this.#end(session, 'failed', persist, microphoneError(error))
  }

  #release(session: Session) {
    this.#session = undefined
    session.abort.abort()
    clearTimeout(session.timer)
    clearTimeout(session.disconnectTimer)
    const { pc, audio, audioContext } = session
    if (pc) {
      pc.onicecandidate = pc.ontrack = pc.onconnectionstatechange = null
      pc.close()
    }
    stopTracks(session.stream)
    if (audio) {
      audio.pause()
      audio.srcObject = null
    }
    this.#stopRingtone(session)
    session.micMeter?.source.disconnect()
    session.remoteMeter?.source.disconnect()
    if (audioContext && audioContext.state !== 'closed') void audioContext.close().catch(() => undefined)
  }

  #microphone(inputId: string) {
    const constraints = {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true,
        ...(inputId ? { deviceId: { exact: inputId } } : {}) },
      video: false,
    }
    if (this.#options.getUserMedia) return this.#options.getUserMedia(constraints)
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new DOMException('Microphone unavailable', 'NotAllowedError')
    }
    return navigator.mediaDevices.getUserMedia(constraints)
  }

  #capture(session: Session, inputId: string) {
    const { signal } = session.abort
    signal.throwIfAborted()
    const capture = this.#microphone(inputId)
    return new Promise<MediaStream>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      void capture.then((stream) => {
        signal.removeEventListener('abort', abort)
        if (signal.aborted) stopTracks(stream)
        else resolve(stream)
      }, (error: unknown) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      })
    })
  }

  async #prepare(session: Session) {
    const { signal } = session.abort
    const stream = await this.#capture(session, session.info.inputId)
    if (signal.aborted) {
      stopTracks(stream)
      signal.throwIfAborted()
    }
    session.stream = stream
    const track = stream.getAudioTracks()[0]
    if (!track) throw new Error('Missing audio track')
    track.enabled = !session.info.muted
    session.micMeter = this.#makeMeter(session, stream)
    const iceServers = await this.#options.iceServers(signal)
    signal.throwIfAborted()
    const pc = (this.#options.peerConnection ?? ((config) => new RTCPeerConnection(config)))({ iceServers })
    session.pc = pc
    session.sender = pc.addTrack(track, stream)
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate?.candidate || this.#session !== session) return
      const value = candidate.toJSON()
      if (session.accepted) this.#send(session, { type: 'call.ice', candidate: { ...value, candidate: candidate.candidate } })
      else if (session.localIce.length < MAX_ICE_CANDIDATES) session.localIce.push(value)
    }
    pc.ontrack = ({ track: remoteTrack, streams }) => {
      if (this.#session !== session || remoteTrack.kind !== 'audio') return
      const remote = streams[0] ?? new MediaStream([remoteTrack])
      session.remoteStream = remote
      session.remoteMeter?.source.disconnect()
      session.remoteMeter = this.#makeMeter(session, remote)
      void this.#playback(session)
    }
    pc.onconnectionstatechange = () => this.#monitorConnection(session, pc)
    return pc
  }

  async #setRemote(session: Session, pc: RTCPeerConnection, description: RTCSessionDescriptionInit) {
    await pc.setRemoteDescription(description)
    session.abort.signal.throwIfAborted()
    while (session.remoteIce.length) {
      const candidate = session.remoteIce.shift()
      if (candidate) await this.#addIce(pc, candidate)
      session.abort.signal.throwIfAborted()
    }
    session.remoteReady = true
  }

  #flushLocalIce(session: Session) {
    if (this.#session !== session) return
    for (const candidate of session.localIce.splice(0)) {
      if (candidate.candidate) this.#send(session, { type: 'call.ice', candidate: { ...candidate, candidate: candidate.candidate } })
    }
  }

  async #receiveIce(session: Session, candidate: RTCIceCandidateInit) {
    if (session.pc && session.remoteReady) await this.#addIce(session.pc, candidate)
    else if (session.remoteIce.length < MAX_ICE_CANDIDATES) session.remoteIce.push(candidate)
  }

  async #addIce(pc: RTCPeerConnection, candidate: RTCIceCandidateInit) {
    // A stale candidate can be rejected while other valid pairs still connect.
    await pc.addIceCandidate(candidate).catch(() => undefined)
  }

  #monitorConnection(session: Session, pc: RTCPeerConnection) {
    if (this.#session !== session || !session.accepted) return
    if (pc.connectionState === 'connected') {
      clearTimeout(session.timer)
      clearTimeout(session.disconnectTimer)
      session.disconnectTimer = undefined
      this.#update(session, 'active', { startedAt: session.info.startedAt ?? performance.now(), issue: undefined })
    } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      this.hangup('failed')
    } else if (pc.connectionState === 'disconnected' && session.disconnectTimer === undefined) {
      this.#update(session, session.phase, { issue: '语音连接暂时中断，正在恢复。' })
      session.disconnectTimer = setTimeout(() => {
        if (this.#session === session) this.hangup('failed')
      }, 8_000)
    }
  }

  toggleMute() {
    const session = this.#session
    if (!session?.stream) return
    const muted = !session.info.muted
    session.stream.getAudioTracks().forEach((track) => { track.enabled = !muted })
    this.#update(session, session.phase, { muted })
  }

  async devices() {
    const devices = await (this.#options.enumerateDevices?.() ?? navigator.mediaDevices?.enumerateDevices() ?? [])
    return devices.filter((device) => (device.kind === 'audioinput' || device.kind === 'audiooutput')
      && device.deviceId !== '' && device.deviceId !== 'default')
  }

  async changeInput(inputId: string) {
    const session = this.#session
    if (!session?.sender || session.inputSwitching || inputId === session.info.inputId) return
    session.inputSwitching = true
    let stream: MediaStream | undefined
    try {
      stream = await this.#capture(session, inputId)
      session.abort.signal.throwIfAborted()
      const track = stream.getAudioTracks()[0]
      if (!track) throw new Error('Missing audio track')
      track.enabled = !session.info.muted
      await session.sender.replaceTrack(track)
      session.abort.signal.throwIfAborted()
      track.enabled = !session.info.muted
      stopTracks(session.stream)
      session.stream = stream
      stream = undefined
      session.micMeter?.source.disconnect()
      session.micMeter = this.#makeMeter(session, session.stream)
      this.#update(session, session.phase, { inputId })
    } catch (error) {
      if (!session.abort.signal.aborted) throw new Error(microphoneError(error), { cause: error })
    } finally {
      stopTracks(stream)
      session.inputSwitching = false
    }
  }

  get canChangeOutput() {
    return typeof this.#session?.audio?.setSinkId === 'function'
  }

  async changeOutput(outputId: string) {
    const session = this.#session
    if (!session?.audio?.setSinkId) return
    try {
      await session.audio.setSinkId(outputId)
      this.#update(session, session.phase, { outputId })
    } catch (error) {
      if (!session.abort.signal.aborted) throw new Error('无法切换扬声器，请检查浏览器权限或选择系统默认设备。', { cause: error })
    }
  }

  async #playback(session: Session) {
    if (!session.remoteStream) return
    try {
      session.audio ??= (this.#options.createAudio ?? (() => new Audio()))()
      if (session.audio.srcObject !== session.remoteStream) session.audio.srcObject = session.remoteStream
      this.#audioContext(session)
      await session.audio.play()
      this.#update(session, session.phase, { playbackBlocked: false })
    } catch {
      this.#update(session, session.phase, { playbackBlocked: true })
    }
  }

  async playRemoteAudio() {
    if (this.#session) await this.#playback(this.#session)
  }

  #audioContext(session: Session) {
    try {
      session.audioContext ??= (this.#options.createAudioContext ?? (() => new AudioContext()))()
      if (session.audioContext.state === 'suspended') void session.audioContext.resume().catch(() => undefined)
      return session.audioContext
    } catch {
      return undefined
    }
  }

  #startRingtone(session: Session) {
    const context = this.#audioContext(session)
    if (!context) return
    const tone = context.createOscillator()
    const gain = context.createGain()
    const start = context.currentTime
    gain.gain.value = 0
    tone.frequency.value = 480
    tone.connect(gain)
    gain.connect(context.destination)
    for (let offset = 0; offset < CALL_RING_TIMEOUT / 1000; offset += 3) {
      for (const beat of [0, 0.35]) {
        const at = start + offset + beat
        gain.gain.setValueAtTime(0, at)
        gain.gain.linearRampToValueAtTime(0.06, at + 0.03)
        gain.gain.linearRampToValueAtTime(0, at + 0.27)
      }
    }
    tone.start()
    session.ringtone = tone
  }

  #stopRingtone(session: Session) {
    if (!session.ringtone) return
    session.ringtone.stop()
    session.ringtone.disconnect()
    session.ringtone = undefined
  }

  #makeMeter(session: Session, stream: MediaStream): Meter | undefined {
    const context = session.audioContext
    if (!context) return
    try {
      const source = context.createMediaStreamSource(stream)
      const analyser = context.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      return { source, analyser, samples: new Float32Array(analyser.fftSize) }
    } catch {
      return undefined
    }
  }

  levels() {
    const session = this.#session
    return { microphone: session?.info.muted ? 0 : level(session?.micMeter), remote: level(session?.remoteMeter) }
  }
}
