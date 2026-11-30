import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MlsClient } from './mls'
import { LimClient, LimError, packRecord, toBase64 } from './protocol'
import { db, enqueue, readRoomPreviews, readTimeline, roomKey } from './storage'
import { deliver, synchronizeOnce, synchronizeRoom } from './sync'
import type { RoomConnection } from './sync'

const identity = { generation: crypto.randomUUID(), device: crypto.randomUUID(), account: crypto.randomUUID() }
const id = crypto.randomUUID()
const room = roomKey(identity, id)

function link(client: LimClient): RoomConnection {
  return { client, identity, room, mls: new MlsClient(client, identity),
    conversation: { conversation_id: id, after: '0', last_seq: '1', profile: 'host' } }
}

beforeEach(async () => {
  await db.delete()
  await db.open()
})
afterEach(() => vi.restoreAllMocks())

describe('sync transport', () => {
  it('prefers binary for an inactive room and updates its preview', async () => {
    const client = new LimClient('a'.repeat(64))
    const header = {
      v: 1, type: 'event.message', profile: 'host', content_type: 'text/plain', created_at: 100,
      recovery_generation: identity.generation, conversation_id: id, conversation_seq: '1',
      account_id: identity.account, device_id: identity.device, client_message_id: crypto.randomUUID(),
    }
    const bytes = new TextEncoder().encode('二进制')
    const record = packRecord(header, bytes)
    const buffer = new ArrayBuffer(4 + record.byteLength)
    new DataView(buffer).setUint32(0, record.byteLength)
    new Uint8Array(buffer).set(new Uint8Array(record), 4)
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(buffer, { headers: {
      'Content-Type': 'application/vnd.lim.events', 'LIM-Generation': identity.generation, 'LIM-Up-To': '1',
    } }))
    await synchronizeOnce(link(client), new AbortController().signal, '1')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(await readRoomPreviews(`${identity.generation}/${identity.device}`)).toEqual({ [id]: { summary: '二进制', updatedAt: 100_000 } })
    expect((await readTimeline(room)).cursor?.after).toBe('1')
  })

  it('uses JSON-RPC for a legacy Host endpoint and only waits when realtime is unavailable', async () => {
    const client = new LimClient('b'.repeat(64))
    const connection = link(client)
    const ctrl = new AbortController()
    const status = vi.fn()
    const failed = vi.fn()
    const unsupported = new LimError('unsupported_endpoint')
    vi.spyOn(client, 'eventsBinary').mockRejectedValue(unsupported)
    const events = vi.spyOn(client, 'events').mockResolvedValueOnce({
      events: [{ seq: '1', client_message_id: crypto.randomUUID(), device_id: identity.device,
        content_type: 'text/plain', payload_base64: toBase64(new TextEncoder().encode('旧接口')) }],
      next_after: '1', up_to: '1',
    }).mockResolvedValue({ events: [], next_after: '1', up_to: '1' })
    const wait = vi.spyOn(client, 'wait').mockImplementation(async () => {
      ctrl.abort()
      return false
    })
    await synchronizeRoom(connection, ctrl.signal, status, failed, true)
    expect(events).toHaveBeenCalledTimes(1)
    expect(wait).not.toHaveBeenCalled()
    await synchronizeRoom(connection, ctrl.signal, status, failed)
    expect(wait).toHaveBeenCalledExactlyOnceWith(identity.generation, id, '1', ctrl.signal)
    expect(failed).not.toHaveBeenCalled()

    const send = vi.spyOn(client, 'send').mockResolvedValue({ seq: '2', replayed: false })
    vi.spyOn(client, 'sendBinary').mockRejectedValue(unsupported)
    await enqueue(room, '旧版发送')
    const [pending] = (await readTimeline(room)).pending
    const signal = new AbortController().signal
    await deliver(connection, pending, signal, failed)
    expect(send).toHaveBeenCalledWith(identity.generation, id, pending.id, pending.text, signal, 'text/plain')
    expect((await readTimeline(room)).pending[0].status).toBe('accepted')
  })

  it('fails closed when an MLS event endpoint is missing', async () => {
    const client = new LimClient('c'.repeat(64))
    const connection = link(client)
    connection.conversation = { ...connection.conversation, profile: 'mls', group_instance_id: crypto.randomUUID(), epoch: '1' }
    const encrypted = vi.spyOn(connection.mls, 'ensureGroup').mockResolvedValue({
      room, groupInstanceId: connection.conversation.group_instance_id!, seq: '0',
      epoch: '1', state: new Uint8Array(0), revision: 'stored', updatedAt: 0,
    })
    await db.mlsGroups.add(await encrypted(connection.conversation, new AbortController().signal))
    vi.spyOn(client, 'eventsBinary').mockRejectedValue(new LimError('unsupported_endpoint'))
    const rpc = vi.spyOn(client, 'events')
    await expect(synchronizeOnce(connection, new AbortController().signal)).rejects.toMatchObject({ kind: 'unsupported_endpoint' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('keeps an MLS outbox entry queued during rekey and retries it when sending resumes', async () => {
    const client = new LimClient('a'.repeat(64))
    const connection = link(client)
    const groupInstanceId = crypto.randomUUID()
    connection.conversation = { ...connection.conversation, profile: 'mls', group_instance_id: groupInstanceId, epoch: '1' }
    const group = { room, groupInstanceId, seq: '0', epoch: '1', state: new Uint8Array(0), revision: 'stored', updatedAt: 0 }
    vi.spyOn(connection.mls, 'ensureGroup').mockResolvedValue(group)
    await db.mlsGroups.add(group)
    vi.spyOn(client, 'eventsBinary').mockResolvedValue({ events: [], next_after: '0', up_to: '0' })
    await enqueue(room, '等待换钥', 'text/plain', 'mls')
    const [pending] = (await readTimeline(room)).pending
    const send = vi.spyOn(connection.mls, 'send').mockRejectedValueOnce(new LimError('rekey_required'))
      .mockImplementationOnce(async () => {
        expect(await db.outbox.get(pending.id)).toMatchObject({ status: 'queued' })
        return { seq: '1', replayed: false }
      })
    const failed = vi.fn()
    await deliver(connection, pending, new AbortController().signal, failed)
    expect(send).toHaveBeenCalledTimes(2)
    expect((await readTimeline(room)).pending[0].status).toBe('accepted')
    expect(failed).not.toHaveBeenCalled()
  })
})
