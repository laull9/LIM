import { z } from 'zod'
import { explain, LimError, sessionEnded } from './protocol'
import type { Identity } from './protocol'

const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
const generation = { recovery_generation: uuid }
const version = { v: z.literal(1) }
const callBase = { ...version, call_id: uuid, conversation_id: uuid }
const target = { ...callBase, target_device: uuid.optional() }
export const MAX_CALL_FRAME_BYTES = 32 * 1024
const callFrames = z.discriminatedUnion('type', [
  z.object({ ...callBase, type: z.literal('call.invite'), media: z.literal('audio'),
    sdp: z.string().min(1), from_account: uuid.optional(), from_device: uuid.optional(),
    resume_token: uuid.optional(),
    mls_epoch: z.string().regex(/^(0|[1-9][0-9]{0,18})$/).optional() }),
  z.object({ ...target, type: z.literal('call.ringing'), device_id: uuid }),
  z.object({ ...target, type: z.literal('call.accept'), sdp: z.string().min(1), device_id: uuid,
    resume_token: uuid.optional() }),
  z.object({ ...callBase, type: z.literal('call.answered_elsewhere'), accepted_by_device: uuid }),
  z.object({ ...target, type: z.literal('call.reject'), reason: z.enum(['declined', 'busy']),
    // Servers explain pre-ring rejections; unknown values from newer servers stay generic.
    detail: z.string().max(32).optional() }),
  z.object({ ...target, type: z.literal('call.ice'), candidate: z.object({
    candidate: z.string().min(1), sdpMid: z.string().nullable().optional(),
    sdpMLineIndex: z.number().int().min(0).max(65_535).nullable().optional(),
    usernameFragment: z.string().nullable().optional(),
  }).refine((value) => value.sdpMid != null || value.sdpMLineIndex != null) }),
  z.object({ ...target, type: z.literal('call.restart_request') }),
  z.object({ ...target, type: z.literal('call.restart_offer'), restart_id: uuid, sdp: z.string().min(1) }),
  z.object({ ...target, type: z.literal('call.restart_answer'), restart_id: uuid, sdp: z.string().min(1) }),
  z.object({ ...callBase, type: z.literal('call.resume'), resume_token: uuid }),
  z.object({ ...callBase, type: z.literal('call.resumed'), peer_online: z.boolean() }),
  z.object({ ...target, type: z.literal('call.hangup'), reason: z.enum(['normal', 'cancel', 'timeout', 'failed']) }),
])
export type CallSignal = z.infer<typeof callFrames>
export type OutgoingCallSignal = Exclude<CallSignal, { type: 'call.answered_elsewhere' | 'call.resumed' }>
const callEncoder = new TextEncoder()

const frames = z.discriminatedUnion('type', [
  z.object({ ...version, type: z.literal('session.challenge'), nonce: z.string().regex(/^[0-9a-f]+$/),
    expires_in: z.number().positive().max(5) }),
  z.object({ ...version, ...generation, type: z.literal('session.ready'), account: uuid, device: uuid }),
  z.object({ ...version, ...generation, type: z.literal('sync.hint'), conversation_id: uuid,
    up_to: z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine((seq) => BigInt(seq) <= 9223372036854775807n) }),
  z.object({ ...version, ...generation, type: z.literal('catalog.changed') }),
  z.object({ ...version, type: z.literal('subscribed'), conversations: z.array(uuid).max(64) }),
  z.object({ ...version, type: z.literal('pong') }),
  z.object({ ...version, type: z.literal('error'), code: z.string().min(1),
    call_id: uuid.optional(), retryable: z.boolean().optional() }),
])

interface LimSocketOptions {
  identity: Identity
  token: () => string
  refreshAccess: (signal: AbortSignal, rejected: string) => Promise<string>
  onOnline: (online: boolean) => void
  onHint: (id: string, upTo: string) => void
  onCatalog: () => void
  onCall?: (signal: CallSignal) => void
  onCallError?: (callId: string, error: LimError) => void
  onError?: (error: LimError) => void
  onSessionEnded: (reason: string) => void
  url?: string
  connect?: (url: string, protocol: string) => WebSocket
}

export const MAX_SUBSCRIPTIONS = 64

export class LimSocket {
  readonly #options: LimSocketOptions
  #socket?: WebSocket
  #lifetime?: AbortController
  #retry?: ReturnType<typeof setTimeout>
  #handshake?: ReturnType<typeof setTimeout>
  #heartbeat?: ReturnType<typeof setInterval>
  #delay = 1000
  #ready = false
  #authenticated = false
  #refreshing = false
  #pendingSince?: number
  #token = ''
  #rooms = new Set<string>()
  #subscribed = new Set<string>()
  #subscribing?: { desired: Set<string>; requested: Set<string> }

  constructor(options: LimSocketOptions) {
    this.#options = options
  }

  get online() { return this.#ready }

  start() {
    if (this.#lifetime) return
    this.#lifetime = new AbortController()
    this.#open()
  }

  stop() {
    this.#lifetime?.abort()
    this.#lifetime = undefined
    clearTimeout(this.#retry)
    this.#close()
    this.#delay = 1000
  }

  setSubscriptions(ids: Iterable<string>) {
    this.#rooms = new Set(Array.from(new Set(ids)).slice(0, MAX_SUBSCRIPTIONS))
    this.#syncSubscriptions()
  }

  sendCall(frame: OutgoingCallSignal) {
    if (!this.#ready || this.#socket?.readyState !== 1) return false
    const payload = JSON.stringify(frame)
    if (callEncoder.encode(payload).length > MAX_CALL_FRAME_BYTES) return false
    try {
      this.#socket.send(payload)
      return true
    } catch {
      return false
    }
  }

  #syncSubscriptions() {
    if (!this.#ready || this.#subscribing) return
    const remove = [...this.#subscribed].filter((id) => !this.#rooms.has(id))
    const add = [...this.#rooms].filter((id) => !this.#subscribed.has(id))
    if (remove.length) {
      this.#send('unsubscribe', { conversations: remove })
      for (const id of remove) this.#subscribed.delete(id)
    }
    if (add.length) {
      this.#subscribing = { desired: this.#rooms, requested: new Set(add) }
      this.#send('subscribe', { conversations: add })
    }
  }

  #open() {
    if (!this.#lifetime || this.#socket) return
    try {
      const url = this.#options.url ?? new URL('/v1/ws', location.href.replace(/^http/, 'ws')).href
      const socket = (this.#options.connect ?? ((endpoint, protocol) => new WebSocket(endpoint, protocol)))(url, 'lim.v1')
      this.#socket = socket
      socket.onmessage = (event) => {
        if (this.#socket === socket) this.#receive(event.data)
      }
      socket.onclose = (event) => {
        if (this.#socket !== socket || this.#refreshing) return
        if (event.code === 4001 || event.code === 4401) void this.#renew()
        else this.#reconnect()
      }
      socket.onerror = () => {
        if (this.#socket === socket && !this.#refreshing) this.#reconnect()
      }
      this.#handshake = setTimeout(() => this.#reconnect(), 10_000)
    } catch {
      this.#reconnect()
    }
  }

  #close() {
    clearTimeout(this.#handshake)
    clearInterval(this.#heartbeat)
    this.#pendingSince = undefined
    const socket = this.#socket
    this.#socket = undefined
    this.#authenticated = false
    this.#subscribed.clear()
    this.#subscribing = undefined
    if (socket) {
      socket.onmessage = socket.onerror = socket.onclose = null
      socket.close()
    }
    if (this.#ready) {
      this.#ready = false
      this.#options.onOnline(false)
    }
  }

  #reconnect() {
    this.#close()
    if (!this.#lifetime) return
    clearTimeout(this.#retry)
    this.#retry = setTimeout(() => this.#open(), this.#delay)
    this.#delay = Math.min(this.#delay * 2, 30_000)
  }

  async #renew() {
    const current = this.#lifetime
    if (!current || this.#refreshing) return
    this.#refreshing = true
    this.#close()
    try {
      await this.#options.refreshAccess(current.signal, this.#token)
      if (this.#lifetime === current) this.#open()
    } catch (error) {
      if (this.#lifetime !== current) return
      if (sessionEnded(error)) this.#end(error as LimError)
      else this.#reconnect()
    } finally {
      this.#refreshing = false
    }
  }

  #end(error: LimError) {
    this.stop()
    this.#options.onSessionEnded(explain(error))
  }

  #send(type: string, data?: object) {
    if (this.#socket?.readyState === 1) this.#socket.send(JSON.stringify({ v: 1, type, ...data }))
  }

  #receive(data: unknown) {
    if (typeof data !== 'string' || data.length > 65_536) return this.#reconnect()
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return this.#reconnect()
    }
    if (parsed && typeof parsed === 'object' && 'type' in parsed
      && typeof parsed.type === 'string' && parsed.type.startsWith('call.')) {
      if (!this.#ready) return this.#reconnect()
      if (callEncoder.encode(data).length > MAX_CALL_FRAME_BYTES) return
      const frame = callFrames.safeParse(parsed)
      if (frame.success && (!('target_device' in frame.data) || frame.data.target_device === undefined
        || frame.data.target_device === this.#options.identity.device)) this.#options.onCall?.(frame.data)
      return
    }
    const frame = frames.safeParse(parsed)
    if (!frame.success) return this.#reconnect()
    const message = frame.data
    const { identity } = this.#options
    if ('recovery_generation' in message && message.recovery_generation !== identity.generation) {
      return this.#end(new LimError('recovery_required'))
    }
    if (message.type === 'error') {
      const error = new LimError(message.code, message.retryable)
      if (message.call_id) this.#options.onCallError?.(message.call_id, error)
      else if (['unauthenticated', 'token_expired', 'access_expired'].includes(error.kind)) void this.#renew()
      else if (sessionEnded(error)) this.#end(error)
      else {
        // An unscoped admission or storage error can reject the outstanding subscribe.
        if (['overloaded', 'temporarily_unavailable', 'subscription_limit'].includes(error.kind)) this.#subscribing = undefined
        this.#options.onError?.(error)
      }
      return
    }
    if (!this.#ready) {
      if (message.type === 'session.challenge' && !this.#authenticated && this.#socket?.protocol === 'lim.v1') {
        this.#authenticated = true
        this.#token = this.#options.token()
        this.#send('session.authenticate', { token: this.#token, generation: identity.generation })
        clearTimeout(this.#handshake)
        this.#handshake = setTimeout(() => this.#reconnect(), message.expires_in * 1000)
      } else if (message.type === 'session.ready' && this.#authenticated
        && message.account === identity.account && message.device === identity.device) {
        clearTimeout(this.#handshake)
        this.#ready = true
        this.#delay = 1000
        this.#heartbeat = setInterval(() => {
          const now = performance.now()
          if (this.#pendingSince !== undefined && now - this.#pendingSince >= 60_000) this.#reconnect()
          else {
            this.#pendingSince ??= now
            this.#send('ping')
          }
        }, 30_000)
        this.#syncSubscriptions()
        this.#options.onOnline(true)
      } else {
        this.#reconnect()
      }
      return
    }
    if (message.type === 'pong') this.#pendingSince = undefined
    if (message.type === 'catalog.changed') this.#options.onCatalog()
    if (message.type === 'subscribed' && this.#subscribing) {
      const { desired, requested } = this.#subscribing
      this.#subscribing = undefined
      // The server acknowledges the authorized subset of this request only.
      for (const id of message.conversations) {
        if (requested.has(id)) this.#subscribed.add(id)
      }
      if (desired !== this.#rooms) this.#syncSubscriptions()
    }
    if (message.type === 'sync.hint' && this.#rooms.has(message.conversation_id)) {
      this.#options.onHint(message.conversation_id, message.up_to)
    }
  }
}
