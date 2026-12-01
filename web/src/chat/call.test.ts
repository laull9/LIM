import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CALL_RING_TIMEOUT, CallController } from './call'
import type { Conversation } from './protocol'
import { LimError } from './protocol'
import type { CallRecord } from './rich-message'
import { claimVoicePlayback, pauseAllVoicePlayers } from './voice-focus'
import type { OutgoingCallSignal } from './ws'

const room = {
  conversation_id: crypto.randomUUID(), after: '0', last_seq: '0',
  profile: 'mls', kind: 'direct', epoch: '5', group_instance_id: crypto.randomUUID(),
} satisfies Conversation
const candidate = {
  candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 50000 typ host',
  sdpMid: '0', sdpMLineIndex: 0,
}

function microphone() {
  const track = { kind: 'audio', enabled: true, stop: vi.fn() }
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream
  return { track, stream }
}

function pendingMicrophone() {
  let resolve!: (stream: MediaStream) => void
  const promise = new Promise<MediaStream>((complete) => { resolve = complete })
  return { promise, resolve }
}

class PeerConnection {
  localDescription: RTCSessionDescriptionInit | null = null
  remoteDescription: RTCSessionDescriptionInit | null = null
  connectionState: RTCPeerConnectionState = 'new'
  onicecandidate?: RTCPeerConnection['onicecandidate']
  ontrack?: RTCPeerConnection['ontrack']
  onconnectionstatechange?: RTCPeerConnection['onconnectionstatechange']
  readonly replaceTrack = vi.fn(async () => {})
  readonly addTrack = vi.fn(() => ({ replaceTrack: this.replaceTrack }))
  readonly createOffer = vi.fn(async () => ({ type: 'offer', sdp: 'offer' }) as const)
  readonly createAnswer = vi.fn(async () => ({ type: 'answer', sdp: 'answer' }) as const)
  readonly setLocalDescription = vi.fn(async (value: RTCSessionDescriptionInit) => {
    this.localDescription = value
    this.emitIce()
  })
  readonly setRemoteDescription = vi.fn(async (value: RTCSessionDescriptionInit) => { this.remoteDescription = value })
  readonly addIceCandidate = vi.fn(async (value: RTCIceCandidateInit) => { void value })
  readonly close = vi.fn(() => { this.connectionState = 'closed' })

  emitIce() {
    this.onicecandidate?.call(this as unknown as RTCPeerConnection, {
      candidate: { ...candidate, toJSON: () => candidate },
    } as RTCPeerConnectionIceEvent)
  }

  emitTrack(stream: MediaStream) {
    this.ontrack?.call(this as unknown as RTCPeerConnection, {
      track: stream.getAudioTracks()[0], streams: [stream],
    } as unknown as RTCTrackEvent)
  }

  changeState(state: RTCPeerConnectionState) {
    this.connectionState = state
    this.onconnectionstatechange?.call(this as unknown as RTCPeerConnection, new Event('connectionstatechange'))
  }
}

function endpoint(device = crypto.randomUUID(), createAudioContext?: () => AudioContext) {
  const account = crypto.randomUUID()
  const pc = new PeerConnection()
  const mic = microphone()
  const frames: OutgoingCallSignal[] = []
  const record = vi.fn(async (roomId: string, record: CallRecord) => { void roomId; void record })
  const play = vi.fn(async () => {})
  const pause = vi.fn()
  const setSinkId = vi.fn(async () => {})
  const audio = { play, pause, setSinkId, srcObject: null }
  const iceServers = [{ urls: ['stun:example.com'] }]
  const createPeer = vi.fn(() => pc as unknown as RTCPeerConnection)
  const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => { void constraints; return mic.stream })
  const controller = new CallController({
    deviceId: device,
    iceServers: async () => iceServers,
    peerConnection: createPeer,
    getUserMedia,
    createAudioContext,
    createAudio: () => audio as unknown as HTMLAudioElement,
    enumerateDevices: async () => [
      { kind: 'audioinput', deviceId: 'headset', label: 'Headset' },
      { kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' },
      { kind: 'videoinput', deviceId: 'camera', label: 'Camera' },
    ] as MediaDeviceInfo[],
  })
  const send = vi.fn((frame: OutgoingCallSignal) => {
    frames.push(frame)
    return true
  })
  controller.bindTransport({ online: () => true, send, record })
  return { device, account, pc, mic, frames, record, controller, createPeer, getUserMedia, audio, iceServers, send }
}

type Endpoint = ReturnType<typeof endpoint>

async function invite(caller: Endpoint, ...receivers: Endpoint[]) {
  await caller.controller.startCall(room, receivers[0].account)
  const frame = caller.frames[0]
  if (frame.type !== 'call.invite') throw new Error('Missing invite')
  for (const receiver of receivers) {
    await receiver.controller.receive({ ...frame, from_account: caller.account, from_device: caller.device })
  }
  return frame
}

async function receiveAll(sender: Endpoint, recipient: Endpoint, start = 0) {
  for (const frame of sender.frames.slice(start)) await recipient.controller.receive(frame)
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }))
afterEach(() => {
  pauseAllVoicePlayers()
  vi.useRealTimers()
})

describe('CallController', () => {
  it('negotiates a private audio call, exchanges trickle ICE and stores a single completed record on hangup', async () => {
    const caller = endpoint()
    const callee = endpoint()
    const pauseCallerVoice = vi.fn()
    claimVoicePlayback(pauseCallerVoice)
    const frame = await invite(caller, callee)
    expect(pauseCallerVoice).toHaveBeenCalledOnce()
    expect(caller.createPeer).toHaveBeenCalledWith({ iceServers: caller.iceServers })
    expect(frame).toMatchObject({ media: 'audio', mls_epoch: '5', sdp: 'offer' })
    expect(callee.controller.getSnapshot()).toMatchObject({ phase: 'incoming', ringing: true, peerAccount: caller.account })
    expect(callee.getUserMedia).not.toHaveBeenCalled()
    expect(callee.frames[0]).toMatchObject({ type: 'call.ringing', device_id: callee.device, target_device: caller.device })
    await receiveAll(callee, caller)
    expect(caller.controller.getSnapshot()).toMatchObject({ phase: 'outgoing', ringing: true })

    await callee.controller.receive({ v: 1, type: 'call.ice', call_id: frame.call_id,
      conversation_id: room.conversation_id, candidate, target_device: callee.device })
    expect(callee.pc.addIceCandidate).not.toHaveBeenCalled()
    await callee.controller.acceptCall()
    expect(callee.pc.setRemoteDescription).toHaveBeenCalledWith({ type: 'offer', sdp: 'offer' })
    expect(callee.pc.addIceCandidate).toHaveBeenCalledExactlyOnceWith(candidate)
    expect(callee.frames[1]).toMatchObject({ type: 'call.accept', sdp: 'answer', device_id: callee.device })
    expect(callee.frames[2]).toMatchObject({ type: 'call.ice', candidate, target_device: caller.device })

    await receiveAll(callee, caller, 1)
    expect(caller.pc.setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: 'answer' })
    expect(caller.pc.addIceCandidate).toHaveBeenCalledExactlyOnceWith(candidate)
    expect(caller.frames[1]).toMatchObject({ type: 'call.ice', candidate, target_device: callee.device })
    await receiveAll(caller, callee, 1)

    caller.pc.changeState('connected')
    callee.pc.changeState('connected')
    expect(caller.controller.getSnapshot().phase).toBe('active')
    expect(callee.controller.getSnapshot().phase).toBe('active')
    const remote = microphone().stream
    caller.pc.emitTrack(remote)
    expect(caller.audio.play).toHaveBeenCalledOnce()

    caller.controller.toggleMute()
    expect(caller.mic.track.enabled).toBe(false)
    const replacement = microphone()
    caller.getUserMedia.mockResolvedValueOnce(replacement.stream)
    await caller.controller.changeInput('headset')
    expect(caller.getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({
      audio: expect.objectContaining({ deviceId: { exact: 'headset' } }),
    }))
    expect(replacement.track.enabled).toBe(false)
    expect(caller.pc.replaceTrack).toHaveBeenCalledWith(replacement.track)
    expect(caller.mic.track.stop).toHaveBeenCalledOnce()
    expect(await caller.controller.devices()).toHaveLength(2)
    await caller.controller.changeOutput('speaker')
    expect(caller.audio.setSinkId).toHaveBeenCalledExactlyOnceWith('speaker')

    await vi.advanceTimersByTimeAsync(3210)
    callee.controller.hangup()
    await receiveAll(callee, caller, 3)
    expect(callee.record).toHaveBeenCalledExactlyOnceWith(room.conversation_id, {
      callId: frame.call_id, media: 'audio', outcome: 'completed', duration: 3,
    })
    expect(caller.record).not.toHaveBeenCalled()
    expect(caller.controller.getSnapshot()).toMatchObject({ phase: 'ended', outcome: 'completed' })
    expect(caller.pc.close).toHaveBeenCalledOnce()
    expect(callee.mic.track.stop).toHaveBeenCalledOnce()
    expect(replacement.track.stop).toHaveBeenCalledOnce()
    expect(caller.audio.pause).toHaveBeenCalledOnce()
    expect(caller.audio.srcObject).toBeNull()
  })

  it('stops other ringing devices without writing a record, including when permission is pending', async () => {
    const caller = endpoint()
    const primary = endpoint()
    const secondary = endpoint()
    const frame = await invite(caller, primary, secondary)
    const permission = pendingMicrophone()
    secondary.getUserMedia.mockReturnValueOnce(permission.promise)
    const trying = secondary.controller.acceptCall()
    await primary.controller.acceptCall()
    const answered = {
      v: 1, type: 'call.answered_elsewhere', call_id: frame.call_id,
      conversation_id: room.conversation_id, accepted_by_device: primary.device,
    } as const
    await secondary.controller.receive(answered)
    expect(secondary.controller.getSnapshot()).toEqual({ phase: 'idle' })
    expect(primary.controller.getSnapshot().phase).toBe('connecting')
    permission.resolve(secondary.mic.stream)
    await trying
    expect(secondary.mic.track.stop).toHaveBeenCalledOnce()
    expect(secondary.createPeer).not.toHaveBeenCalled()
    expect(secondary.frames).toHaveLength(1)
    expect(secondary.record).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(CALL_RING_TIMEOUT)
    expect(secondary.controller.getSnapshot()).toEqual({ phase: 'idle' })
  })

  it('stops ringtone and clears the deadline in a second tab sharing the accepting device', async () => {
    const caller = endpoint()
    const primary = endpoint()
    const oscillator = { frequency: { value: 0 }, start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn() }
    const gain = { gain: { value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() }, connect: vi.fn() }
    const close = vi.fn(async () => {})
    const second = endpoint(primary.device, () => ({
      state: 'running', currentTime: 0, createOscillator: () => oscillator, createGain: () => gain, close,
    }) as unknown as AudioContext)
    const { call_id, conversation_id } = await invite(caller, primary, second)
    expect(second.controller.getSnapshot()).toMatchObject({ phase: 'incoming', ringing: true })
    expect(oscillator.start).toHaveBeenCalledOnce()
    await primary.controller.acceptCall()
    const timers = vi.getTimerCount()
    const answer = { v: 1, type: 'call.answered_elsewhere', call_id, conversation_id,
      accepted_by_device: primary.device } as const
    await second.controller.receive({ ...answer, call_id: crypto.randomUUID() })
    expect(second.controller.getSnapshot()).toMatchObject({ phase: 'incoming', ringing: true })
    await second.controller.receive(answer)
    expect(second.controller.getSnapshot()).toEqual({ phase: 'idle' })
    expect(primary.controller.getSnapshot().phase).toBe('connecting')
    expect(oscillator.stop).toHaveBeenCalledOnce()
    expect(oscillator.disconnect).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(timers - 1)
    expect(second.frames).toHaveLength(1)
    expect(second.record).not.toHaveBeenCalled()
  })

  it('releases the losing peer connection when both tabs on one device answer', async () => {
    const caller = endpoint()
    const winner = endpoint()
    const loser = endpoint(winner.device)
    const { call_id, conversation_id } = await invite(caller, winner, loser)
    await Promise.all([winner.controller.acceptCall(), loser.controller.acceptCall()])
    expect(loser.controller.getSnapshot().phase).toBe('connecting')
    await loser.controller.receive({ v: 1, type: 'call.answered_elsewhere', call_id, conversation_id,
      accepted_by_device: winner.device })
    expect(loser.controller.getSnapshot()).toEqual({ phase: 'idle' })
    expect(loser.pc.close).toHaveBeenCalledOnce()
    expect(loser.mic.track.stop).toHaveBeenCalledOnce()
    expect(loser.record).not.toHaveBeenCalled()
    expect(winner.controller.getSnapshot().phase).toBe('connecting')
  })

  it('ends only the matching outgoing call when signaling reports a scoped error', async () => {
    const caller = endpoint()
    const callee = endpoint()
    const frame = await invite(caller, callee)
    const error = new LimError('rate_limited', true)
    caller.controller.signalingError(crypto.randomUUID(), error)
    expect(caller.controller.getSnapshot().phase).toBe('outgoing')
    caller.controller.signalingError(frame.call_id, error)
    expect(caller.controller.getSnapshot()).toMatchObject({ phase: 'ended', outcome: 'failed', issue: error.message })
    expect(caller.pc.close).toHaveBeenCalledOnce()
    expect(caller.mic.track.stop).toHaveBeenCalledOnce()
  })

  it('keeps an accepted call alive through a throttled ICE relay and explains a later ICE failure', async () => {
    const caller = endpoint()
    const callee = endpoint()
    const frame = await invite(caller, callee)
    await callee.controller.acceptCall()
    await receiveAll(callee, caller)
    const error = new LimError('rate_limited', true)
    caller.controller.signalingError(frame.call_id, error)
    expect(caller.controller.getSnapshot()).toMatchObject({ phase: 'connecting', issue: error.message })
    caller.pc.changeState('failed')
    expect(caller.controller.getSnapshot()).toMatchObject({
      phase: 'ended', outcome: 'failed', issue: expect.stringContaining('STUN/TURN'),
    })
    expect(caller.frames.at(-1)).toMatchObject({ type: 'call.hangup', reason: 'failed' })
  })

  it('explains why the server refused to ring the callee', async () => {
    for (const [detail, issue] of [['offline', '不在线'], ['restricted', '联系人'], ['future', '暂时无法接听']]) {
      const caller = endpoint()
      await caller.controller.startCall(room, crypto.randomUUID())
      const { call_id, conversation_id } = caller.frames[0]
      await caller.controller.receive({ v: 1, type: 'call.reject', reason: 'declined', detail, call_id, conversation_id })
      expect(caller.controller.getSnapshot()).toMatchObject({
        phase: 'ended', outcome: 'failed', issue: expect.stringContaining(issue),
      })
    }
  })

  it('rejects a second invite as busy while leaving the current call intact', async () => {
    const first = endpoint()
    const recipient = endpoint()
    const second = endpoint()
    const original = await invite(first, recipient)
    const other = await invite(second, recipient)
    expect(recipient.frames[1]).toMatchObject({ type: 'call.reject', reason: 'busy', call_id: other.call_id })
    await receiveAll(recipient, second, 1)
    expect(second.controller.getSnapshot()).toMatchObject({ phase: 'ended', outcome: 'failed', issue: '对方正在通话。' })
    expect(second.record).toHaveBeenCalledTimes(1)
    expect(recipient.controller.getSnapshot()).toMatchObject({ phase: 'incoming', id: original.call_id })
    expect(recipient.record).not.toHaveBeenCalled()
  })

  it('records an undelivered call without attributing a refusal to the recipient', async () => {
    const caller = endpoint()
    await caller.controller.startCall(room, crypto.randomUUID())
    const { call_id, conversation_id } = caller.frames[0]
    await caller.controller.receive({ v: 1, type: 'call.reject', reason: 'declined', call_id, conversation_id })
    expect(caller.controller.getSnapshot()).toMatchObject({ phase: 'ended', outcome: 'failed' })
    expect(caller.record).toHaveBeenCalledExactlyOnceWith(conversation_id, {
      callId: call_id, media: 'audio', outcome: 'failed', duration: 0,
    })
  })

  it('writes a missed record only on the caller after 45 seconds', async () => {
    const caller = endpoint()
    const callee = endpoint()
    const frame = await invite(caller, callee)
    await vi.advanceTimersByTimeAsync(CALL_RING_TIMEOUT - 1)
    expect(caller.controller.getSnapshot().phase).toBe('outgoing')
    expect(callee.controller.getSnapshot().phase).toBe('incoming')
    await vi.advanceTimersByTimeAsync(1)
    expect(caller.frames.at(-1)).toMatchObject({ type: 'call.hangup', reason: 'timeout', call_id: frame.call_id })
    await receiveAll(caller, callee, 1)
    expect(caller.record).toHaveBeenCalledExactlyOnceWith(room.conversation_id, {
      callId: frame.call_id, media: 'audio', outcome: 'missed', duration: 0,
    })
    expect(callee.record).not.toHaveBeenCalled()
    expect(callee.controller.getSnapshot()).toMatchObject({ phase: 'ended', outcome: 'missed' })
  })

  it('stores a rejection on the ringing device and quietly dismisses sibling devices', async () => {
    const caller = endpoint()
    const callee = endpoint()
    const other = endpoint()
    const frame = await invite(caller, callee, other)
    await receiveAll(callee, caller)
    callee.controller.rejectCall()
    await receiveAll(callee, caller, 1)
    await other.controller.receive({
      v: 1, type: 'call.reject', reason: 'declined', call_id: frame.call_id, conversation_id: room.conversation_id,
    })
    expect(caller.controller.getSnapshot()).toMatchObject({ phase: 'ended', outcome: 'declined' })
    expect(other.controller.getSnapshot().phase).toBe('idle')
    expect(callee.record).toHaveBeenCalledExactlyOnceWith(room.conversation_id, {
      callId: frame.call_id, media: 'audio', outcome: 'declined', duration: 0,
    })
    expect(caller.record).not.toHaveBeenCalled()
    expect(other.record).not.toHaveBeenCalled()
  })

  it('writes one canceled record if the caller cancels; ignores late microphone permission', async () => {
    const caller = endpoint()
    const permission = pendingMicrophone()
    caller.getUserMedia.mockReturnValueOnce(permission.promise)
    const start = caller.controller.startCall(room)
    caller.controller.hangup()
    permission.resolve(caller.mic.stream)
    await start
    expect(caller.mic.track.stop).toHaveBeenCalledOnce()
    expect(caller.createPeer).not.toHaveBeenCalled()
    expect(caller.frames).toEqual([])
    expect(caller.record).toHaveBeenCalledExactlyOnceWith(room.conversation_id,
      expect.objectContaining({ outcome: 'canceled', duration: 0 }))
  })

  it('releases the call UI when a microphone permission prompt is left unanswered', async () => {
    const caller = endpoint()
    const permission = pendingMicrophone()
    caller.getUserMedia.mockReturnValueOnce(permission.promise)
    const start = caller.controller.startCall(room)
    await vi.advanceTimersByTimeAsync(CALL_RING_TIMEOUT)
    await expect(start).resolves.toBe(false)
    expect(caller.controller.getSnapshot()).toMatchObject({ phase: 'ended', outcome: 'failed' })
    expect(caller.frames).toHaveLength(0)
    permission.resolve(caller.mic.stream)
    await permission.promise
    expect(caller.mic.track.stop).toHaveBeenCalledOnce()
  })

  it('reports denied microphone permission and never sends an offer', async () => {
    const caller = endpoint()
    caller.getUserMedia.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'))
    expect(await caller.controller.startCall(room)).toBe(false)
    expect(caller.frames).toHaveLength(0)
    expect(caller.controller.getSnapshot()).toMatchObject({
      phase: 'ended', outcome: 'failed', issue: '麦克风权限受限，请在浏览器中允许麦克风。',
    })
  })

  it('keeps connected media alive across signaling outages and expires failed connections', async () => {
    const caller = endpoint()
    const callee = endpoint()
    await invite(caller, callee)
    await callee.controller.acceptCall()
    await receiveAll(callee, caller)
    caller.pc.changeState('connected')
    caller.controller.signalingLost()
    expect(caller.controller.getSnapshot().phase).toBe('active')
    caller.controller.signalingRestored()
    const resume = caller.frames.at(-1)
    expect(resume).toMatchObject({ type: 'call.resume', resume_token: expect.any(String) })
    await caller.controller.receive({ v: 1, type: 'call.resumed', call_id: resume!.call_id,
      conversation_id: room.conversation_id, peer_online: true })
    caller.pc.changeState('disconnected')
    await vi.advanceTimersByTimeAsync(1199)
    caller.pc.changeState('connected')
    await vi.advanceTimersByTimeAsync(1)
    expect(caller.controller.getSnapshot().phase).toBe('active')
    caller.pc.changeState('disconnected')
    await vi.advanceTimersByTimeAsync(8000)
    expect(caller.controller.getSnapshot()).toMatchObject({ phase: 'ended', outcome: 'failed' })
    expect(caller.pc.close).toHaveBeenCalledOnce()
  })

  it('renegotiates an established call with ICE restart and keeps its original start time', async () => {
    const caller = endpoint()
    const callee = endpoint()
    await invite(caller, callee)
    await callee.controller.acceptCall()
    await receiveAll(callee, caller)
    caller.pc.changeState('connected')
    callee.pc.changeState('connected')
    const before = caller.controller.getSnapshot()
    const callerStart = caller.frames.length
    const calleeStart = callee.frames.length
    caller.pc.changeState('disconnected')
    await vi.advanceTimersByTimeAsync(1200)
    expect(caller.pc.createOffer).toHaveBeenLastCalledWith({ iceRestart: true })
    expect(caller.frames[callerStart]).toMatchObject({ type: 'call.restart_offer', target_device: callee.device })
    await receiveAll(caller, callee, callerStart)
    expect(callee.frames[calleeStart]).toMatchObject({ type: 'call.restart_answer', target_device: caller.device })
    await receiveAll(callee, caller, calleeStart)
    caller.pc.changeState('connected')
    await vi.advanceTimersByTimeAsync(8000)
    expect(caller.controller.getSnapshot()).toEqual(before)
    expect(caller.record).not.toHaveBeenCalled()
  })
})
