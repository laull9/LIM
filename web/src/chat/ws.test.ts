import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LimSocket } from './ws'
import type { OutgoingCallSignal } from './ws'

const identity = { generation: crypto.randomUUID(), account: crypto.randomUUID(), device: crypto.randomUUID() }

class Socket {
  readyState = 1
  protocol = 'lim.v1'
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  sent: unknown[] = []
  send(value: string) { this.sent.push(JSON.parse(value)) }
  close() { this.readyState = 3 }
  receive(message: object) { this.onmessage?.({ data: JSON.stringify({ v: 1, ...message }) }) }
  ready() {
    this.receive({ type: 'session.challenge', nonce: 'deadbeef', expires_in: 5 })
    this.receive({ type: 'session.ready', recovery_generation: identity.generation, account: identity.account, device: identity.device })
  }
}

function setup() {
  const sockets: Socket[] = []
  const onOnline = vi.fn()
  const onHint = vi.fn()
  const onCatalog = vi.fn()
  const onCall = vi.fn()
  const onCallError = vi.fn()
  const onError = vi.fn()
  const onSessionEnded = vi.fn()
  let token = 'old'
  const refreshAccess = vi.fn(async () => (token = 'renewed'))
  const connect = vi.fn(() => {
    const socket = new Socket()
    sockets.push(socket)
    return socket as unknown as WebSocket
  })
  const client = new LimSocket({ identity, token: () => token, refreshAccess, onOnline, onHint,
    onCatalog, onCall, onCallError, onError, onSessionEnded, connect, url: 'wss://lim.example/v1/ws' })
  return { sockets, client, connect, onOnline, onHint, onCatalog, onCall, onCallError, onError, onSessionEnded, refreshAccess }
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] }))
afterEach(() => vi.useRealTimers())

describe('LimSocket', () => {
  it('authenticates on challenge and follows subscriptions for active and inactive conversations', () => {
    const { client, sockets, connect, onOnline, onHint, onCatalog } = setup()
    const ids = Array.from({ length: 66 }, () => crypto.randomUUID())
    client.setSubscriptions(ids)
    client.start()
    expect(connect).toHaveBeenLastCalledWith('wss://lim.example/v1/ws', 'lim.v1')
    const first = sockets[0]
    expect(first.sent).toEqual([])
    first.ready()
    expect(onOnline).toHaveBeenCalledWith(true)
    expect(first.sent).toEqual([
      { v: 1, type: 'session.authenticate', token: 'old', generation: identity.generation },
      { v: 1, type: 'subscribe', conversations: ids.slice(0, 64) },
    ])
    first.receive({ type: 'subscribed', conversations: ids.slice(0, 64) })
    client.setSubscriptions([ids[1], ids[65]])
    expect(first.sent.slice(2)).toEqual([
      { v: 1, type: 'unsubscribe', conversations: ids.slice(0, 64).filter((id) => id !== ids[1]) },
      { v: 1, type: 'subscribe', conversations: [ids[65]] },
    ])
    first.receive({ type: 'sync.hint', recovery_generation: identity.generation, conversation_id: ids[0], up_to: '4' })
    first.receive({ type: 'sync.hint', recovery_generation: identity.generation, conversation_id: ids[65], up_to: '4' })
    expect(onHint).toHaveBeenCalledExactlyOnceWith(ids[65], '4')
    first.receive({ type: 'catalog.changed', recovery_generation: identity.generation })
    expect(onCatalog).toHaveBeenCalledTimes(1)
    client.stop()
  })

  it('uses each subscribed receipt to confirm only authorized rooms from that request', () => {
    const { client, sockets } = setup()
    const [allowed, rejected, later] = Array.from({ length: 3 }, () => crypto.randomUUID())
    client.setSubscriptions([allowed, rejected])
    client.start()
    const first = sockets[0]
    first.ready()
    client.setSubscriptions([allowed, later])
    expect(first.sent).toHaveLength(2)
    first.receive({ type: 'subscribed', conversations: [allowed] })
    expect(first.sent.at(-1)).toEqual({ v: 1, type: 'subscribe', conversations: [later] })
    expect(first.sent).toHaveLength(3)
    first.receive({ type: 'subscribed', conversations: [later] })
    client.setSubscriptions([later, rejected])
    expect(first.sent.slice(3)).toEqual([
      { v: 1, type: 'unsubscribe', conversations: [allowed] },
      { v: 1, type: 'subscribe', conversations: [rejected] },
    ])
    first.receive({ type: 'subscribed', conversations: [] })
    expect(first.sent).toHaveLength(5)
    client.stop()
  })

  it('dispatches local errors and preserves the ready socket and its confirmed subscriptions', async () => {
    const { client, sockets, onOnline, onHint, onCallError, onError, onSessionEnded, refreshAccess } = setup()
    const callId = crypto.randomUUID()
    const room = crypto.randomUUID()
    client.setSubscriptions([room])
    client.start()
    const first = sockets[0]
    first.ready()
    first.receive({ type: 'subscribed', conversations: [room] })
    first.receive({ type: 'error', code: 'invalid_argument', call_id: callId })
    first.receive({ type: 'error', code: 'rate_limited', call_id: callId, retryable: true })
    first.receive({ type: 'error', code: 'overloaded', retryable: true })
    first.receive({ type: 'error', code: 'subscription_limit' })
    expect(onCallError.mock.calls).toEqual([
      [callId, expect.objectContaining({ kind: 'invalid_argument', retryable: false })],
      [callId, expect.objectContaining({ kind: 'rate_limited', retryable: true })],
    ])
    expect(onError.mock.calls).toEqual([
      [expect.objectContaining({ kind: 'overloaded', retryable: true })],
      [expect.objectContaining({ kind: 'subscription_limit', retryable: false })],
    ])
    client.setSubscriptions([room])
    first.receive({ type: 'sync.hint', recovery_generation: identity.generation, conversation_id: room, up_to: '4' })
    expect(onHint).toHaveBeenCalledExactlyOnceWith(room, '4')
    await vi.advanceTimersByTimeAsync(2000)
    expect(client.online).toBe(true)
    expect(sockets).toHaveLength(1)
    expect(first.sent).toHaveLength(2)
    expect(onOnline).toHaveBeenCalledExactlyOnceWith(true)
    expect(onSessionEnded).not.toHaveBeenCalled()
    expect(refreshAccess).not.toHaveBeenCalled()
    client.stop()
  })

  it('can retry a subscribe rejected by admission without reconnecting or touching confirmed rooms', () => {
    const { client, sockets, onError } = setup()
    const [confirmed, waiting] = [crypto.randomUUID(), crypto.randomUUID()]
    client.setSubscriptions([confirmed])
    client.start()
    const first = sockets[0]
    first.ready()
    first.receive({ type: 'subscribed', conversations: [confirmed] })
    client.setSubscriptions([confirmed, waiting])
    first.receive({ type: 'error', code: 'overloaded', retryable: true })
    client.setSubscriptions([confirmed, waiting])
    expect(first.sent.slice(2)).toEqual([
      { v: 1, type: 'subscribe', conversations: [waiting] },
      { v: 1, type: 'subscribe', conversations: [waiting] },
    ])
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'overloaded', retryable: true }))
    expect(client.online).toBe(true)
    client.stop()
  })

  it('drops to polling on missing pong, exponentially backs off and restores WS subscriptions', async () => {
    const { client, sockets, onOnline } = setup()
    client.start()
    sockets[0].ready()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sockets[0].sent.at(-1)).toEqual({ v: 1, type: 'ping' })
    sockets[0].receive({ type: 'pong' })
    await vi.advanceTimersByTimeAsync(89_999)
    expect(client.online).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(client.online).toBe(false)
    expect(onOnline).toHaveBeenLastCalledWith(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(sockets).toHaveLength(2)
    sockets[1].onclose?.({ code: 1006 })
    await vi.advanceTimersByTimeAsync(1999)
    expect(sockets).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    sockets[2].ready()
    expect(onOnline).toHaveBeenLastCalledWith(true)
    client.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sockets).toHaveLength(3)
  })

  it('routes validated call frames only on the ready socket and preserves the 32 KiB bound', () => {
    const { client, sockets, onCall } = setup()
    const invite = {
      v: 1, type: 'call.invite', call_id: crypto.randomUUID(), conversation_id: crypto.randomUUID(),
      media: 'audio', sdp: 'offer',
    } satisfies OutgoingCallSignal
    expect(client.sendCall(invite)).toBe(false)
    client.start()
    sockets[0].ready()
    expect(client.sendCall(invite)).toBe(true)
    expect(sockets[0].sent.at(-1)).toEqual(invite)
    expect(client.sendCall({ ...invite, sdp: '潮'.repeat(11_000) })).toBe(false)

    sockets[0].receive(invite)
    sockets[0].receive({ ...invite, media: 'video' })
    sockets[0].receive({ ...invite, sdp: '潮'.repeat(11_000) })
    sockets[0].receive({ ...invite, type: 'call.ringing', device_id: identity.device, target_device: crypto.randomUUID() })
    expect(onCall).toHaveBeenCalledExactlyOnceWith(invite)
    expect(client.online).toBe(true)
    client.stop()
  })

  it('refreshes the rejected token and stops on recovery generation change', async () => {
    const { client, sockets, onSessionEnded, refreshAccess } = setup()
    client.start()
    sockets[0].ready()
    sockets[0].receive({ type: 'error', code: 'token_expired', retryable: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(refreshAccess).toHaveBeenCalledWith(expect.any(AbortSignal), 'old')
    sockets[1].ready()
    expect(sockets[1].sent[0]).toMatchObject({ token: 'renewed' })
    sockets[1].receive({ type: 'catalog.changed', recovery_generation: crypto.randomUUID() })
    expect(client.online).toBe(false)
    expect(onSessionEnded).toHaveBeenCalledTimes(1)
  })
})
