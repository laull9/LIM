import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Dexie from 'dexie'
import {
  clearCachedChats, db, enqueue, forgetRoom, markVoiceListened, openRoom, position,
  confirmRead, noteRead, readingState, readDirectory, saveDirectory, searchHistory, readListenedVoices, readRoomPreviews, saveEvents, setFloor,
} from './storage'
import type { SavedMessage } from './storage'
import { projectTimeline } from './rich-message'
import { toBase64 } from './protocol'
import type { Conversation, WireEvent } from './protocol'

const room = 'gen/device/one'
const owner = { account: 'alice', device: 'device' }
const sender = { device: crypto.randomUUID(), account: crypto.randomUUID() }
const bob = { device: crypto.randomUUID(), account: crypto.randomUUID() }

function wire(seq: string, text: string, content_type: WireEvent['content_type'] = 'text/plain'): WireEvent {
  return { seq, client_message_id: crypto.randomUUID(), device_id: sender.device, account_id: sender.account,
    content_type, payload_base64: toBase64(new TextEncoder().encode(text)) }
}

function chat(last_seq: string): Conversation {
  return { conversation_id: crypto.randomUUID(), after: '0', last_seq, profile: 'host' }
}

function recall(seq: string) {
  return JSON.stringify({ v: 1, lim_msg: true, kind: 'recall', targetSeq: seq })
}

beforeEach(async () => {
  vi.stubGlobal('localStorage', { length: 0 })
  await db.delete()
  await db.open()
})

afterEach(() => vi.unstubAllGlobals())

describe('indexed previews', () => {
  it('retains the latest displayable message across backward pages, conflicts and cleanup', async () => {
    await openRoom(room, chat('60'))
    const initial = (await position(room))!
    expect(initial.after).toBe('12')
    await saveEvents(room, initial, [{ ...wire('13', '新消息'), created_at: 120 }, wire('14', recall('5'), 'application/json')], '14', 'forward')
    expect(await readRoomPreviews('gen/device')).toEqual({ one: { summary: '新消息', updatedAt: 120_000 } })
    expect(await readRoomPreviews('gen/other-device')).toEqual({})
    const updated = (await position(room))!
    expect(await saveEvents(room, initial, [wire('13', '过期重试')], '13', 'forward')).toBe(false)
    await saveEvents(room, updated, [wire('12', '旧消息')], '11', 'backward')
    expect(await readRoomPreviews('gen/device')).toEqual({ one: { summary: '新消息', updatedAt: 120_000 } })
    await setFloor(room, '12')
    expect(await readRoomPreviews('gen/device')).toEqual({ one: { summary: '新消息', updatedAt: 120_000 } })
    await setFloor(room, '14')
    expect(await readRoomPreviews('gen/device')).toEqual({})
    await saveEvents(room, (await position(room))!, [wire('15', '待移除')], '15', 'forward')
    await forgetRoom(room)
    expect(await readRoomPreviews('gen/device')).toEqual({})
    await openRoom(room, chat('0'))
    await saveEvents(room, (await position(room))!, [wire('1', '待清除')], '1', 'forward')
    await clearCachedChats(owner)
    expect(await readRoomPreviews('gen/device')).toEqual({})
  })

  it('backfills v2 conversations with an existing timeline on upgrade', async () => {
    await db.delete()
    const old = new Dexie('lim-web')
    old.version(2).stores({
      cursors: 'room', messages: '[room+order]', outbox: 'id, room', conversations: '[scope+id], scope',
    })
    await old.open()
    await old.table('cursors').add({ room, floor: '0', before: '0', after: '2', prepended: 0 })
    const base = { room, device: sender.device, account: sender.account, id: crypto.randomUUID() }
    await old.table('messages').bulkAdd([
      { ...base, seq: '1', order: '1'.padStart(19, '0'), type: 'text/plain', text: '旧缓存' },
      { ...base, seq: '2', order: '2'.padStart(19, '0'), type: 'application/json', text: recall('1') },
    ])
    old.close()
    await db.open()
    expect(await readRoomPreviews('gen/device')).toEqual({ one: { summary: '此消息已撤回', updatedAt: 0 } })
    expect(await searchHistory('gen/device', new Set(['one']), '旧缓存')).toEqual([])
  })
})

describe('local message ownership', () => {
  it('acknowledges only messages from the sending device when Host keys coincide', async () => {
    await openRoom(room, chat('0'))
    await enqueue(room, '待发送')
    const [pending] = await db.outbox.toArray()
    const other = { ...wire('1', '其他设备'), client_message_id: pending.id }
    await saveEvents(room, (await position(room))!, [other], '1', 'forward')
    expect(await db.outbox.get(pending.id)).toEqual(pending)
    const own = { ...wire('2', pending.text), device_id: owner.device, client_message_id: pending.id }
    await saveEvents(room, (await position(room))!, [own], '2', 'forward')
    expect(await db.outbox.get(pending.id)).toBeUndefined()
  })

  it('clears selected device generations and drafts while preserving a second login', async () => {
    const other = 'gen/device-b/two'
    const old = 'old/device/one'
    const drafts = new Map([room, old, other].map((id) => [`lim.draft.${id}`, '草稿']))
    vi.stubGlobal('localStorage', {
      get length() { return drafts.size },
      key: (i: number) => [...drafts.keys()][i],
      removeItem: (key: string) => drafts.delete(key),
    })
    for (const key of [room, old, other]) {
      await openRoom(key, chat('0'))
      await saveEvents(key, (await position(key))!, [wire('1', '历史')], '1', 'forward')
      await enqueue(key, '排队消息')
      await markVoiceListened(key, '1')
    }
    await clearCachedChats(owner)
    expect((await db.messages.toArray()).map((m) => m.room)).toEqual([other])
    expect((await db.outbox.toArray()).map((m) => m.room)).toEqual([other])
    expect(await db.cursors.toCollection().primaryKeys()).toEqual([other])
    expect(await db.listenedVoices.toCollection().primaryKeys()).toEqual([[other, '1']])
    expect(await db.previews.toCollection().primaryKeys()).toEqual([other])
    expect([...drafts.keys()]).toEqual([`lim.draft.${other}`])
  })

  it('checks the recall author before hiding a preview and handles older pages arriving last', async () => {
    await openRoom(room, chat('50'))
    const foreign = { ...wire('3', recall('2'), 'application/json'), account_id: bob.account, device_id: bob.device }
    await saveEvents(room, (await position(room))!, [foreign], '3', 'forward')
    await saveEvents(room, (await position(room))!, [{ ...wire('2', '原文'), created_at: 42 }], '0', 'backward')
    expect((await db.previews.get(room))?.summary).toBe('原文')
    await saveEvents(room, (await position(room))!, [wire('4', recall('2'), 'application/json')], '4', 'forward')
    expect(await db.previews.get(room)).toMatchObject({ summary: '此消息已撤回', seq: '2', updatedAt: 42_000 })
  })
})

describe('listened voice markers', () => {
  it('persists across reopening, isolates rooms and removes stale markers', async () => {
    const second = 'gen/device/two'
    await openRoom(room, chat('0'))
    await openRoom(second, chat('0'))
    await markVoiceListened(room, '1')
    await markVoiceListened(room, '1')
    await markVoiceListened(room, '2')
    await markVoiceListened(second, '3')
    db.close()
    await db.open()
    expect(await readListenedVoices(room)).toEqual(new Set(['1', '2']))
    expect(await readListenedVoices(second)).toEqual(new Set(['3']))
    await setFloor(room, '1')
    await markVoiceListened(room, '1')
    expect(await readListenedVoices(room)).toEqual(new Set(['2']))
    await forgetRoom(room)
    await markVoiceListened(room, '2')
    expect(await readListenedVoices(room)).toEqual(new Set())
    await clearCachedChats(owner)
    expect(await readListenedVoices(second)).toEqual(new Set())
  })

  it('adds the v4 table while preserving existing v3 data', async () => {
    await db.delete()
    const old = new Dexie('lim-web')
    old.version(3).stores({
      cursors: 'room', messages: '[room+order]', outbox: 'id, room', conversations: '[scope+id], scope',
      previews: 'room', mlsIdentities: 'key', mlsEnrollment: 'key', mlsGroups: 'room, groupInstanceId',
      mlsCreations: 'key', mlsTitles: 'room', trustedContacts: 'key, scope',
    })
    await old.open()
    const cursor = { room, floor: '0', before: '0', after: '1', prepended: 0 }
    const message = {
      room, order: '1'.padStart(19, '0'), seq: '1', device: sender.device,
      id: crypto.randomUUID(), type: 'text/plain', text: '已有消息',
    }
    await old.table('cursors').put(cursor)
    await old.table('messages').put(message)
    await old.table('mlsTitles').put({ room, title: '加密会话' })
    old.close()

    await db.open()
    expect(db.verno).toBe(6)
    expect(await position(room)).toEqual(cursor)
    expect(await db.messages.get([room, message.order])).toEqual(message)
    expect(await db.mlsTitles.get(room)).toEqual({ room, title: '加密会话' })
    expect(await readListenedVoices(room)).toEqual(new Set())
    await markVoiceListened(room, '1')
    expect(await readListenedVoices(room)).toEqual(new Set(['1']))
  })
})

describe('recall ownership', () => {
  const base = { room, seq: '1', order: '1', type: 'text/plain', text: '原消息', id: crypto.randomUUID(),
    ...sender } satisfies SavedMessage
  const control = { room, seq: '2', order: '2', type: 'application/json', text: recall('1'), id: crypto.randomUUID(),
    ...bob } satisfies SavedMessage

  it('rejects another member even if the displayed name or device field matches', () => {
    const pending = { room, id: 'pending', status: 'queued', contentType: 'application/json',
      text: recall('1'), queuedAt: Date.now() } as const
    expect(projectTimeline([base, { ...control, device: sender.device }, pending],
      sender.account, sender.device, 'Alice').bySeq.get('1')?.recalled).toBe(false)
  })

  it('allows the original account across devices and matches legacy events on device', () => {
    expect(projectTimeline([base, { ...control, account: sender.account }],
      sender.account, sender.device, 'Alice').bySeq.get('1')?.recalled).toBe(true)
    expect(projectTimeline([{ ...base, account: undefined }, { ...control, device: sender.device, account: undefined }],
      sender.account, sender.device, 'Alice').bySeq.get('1')?.recalled).toBe(true)
  })
})

describe('local history search and read positions', () => {
  const scope = 'gen/device'
  const identity = { ...owner, generation: 'gen' }
  const allowed = new Set(['one', 'two'])
  const one = { ...chat('0'), conversation_id: 'one', read_seq: '0' }
  const two = { ...one, conversation_id: 'two' }
  const file = JSON.stringify({ v: 1, lim_msg: true, kind: 'file', file: {
    name: '会议记录.pdf', mime: 'application/pdf', size: 40, ext: 'pdf', mediaId: crypto.randomUUID(),
    encryption: { alg: 'AES-256-GCM', key_base64: 'private-test-key', iv_base64: 'iv', sha256_hex: 'fixture' },
  } })
  it('finds same-named files in distinct rooms, excludes encryption metadata and removes expired or revoked results', async () => {
    await saveDirectory(scope, [one, two])
    for (const entry of [one, two]) {
      const key = scope + '/' + entry.conversation_id
      await openRoom(key, entry)
      await saveEvents(key, (await position(key))!, [wire('1', file, 'application/json')], '1', 'forward')
    }
    const find = (query: string) => searchHistory(scope, allowed, query)
    expect((await find('记录.PDF')).map((row) => row.room).sort()).toEqual(['one', 'two'])
    expect(await find('private-test-key')).toEqual([])
    expect(await searchHistory('gen/other', allowed, '会议')).toEqual([])
    await setFloor(room, '1')
    expect((await find('会')).map((row) => row.room)).toEqual(['two'])
    await saveDirectory(scope, [one])
    expect(await readDirectory(scope)).toEqual([one])
    expect(await find('会议')).toEqual([])
  })

  it('keeps a later recall effective when an older message arrives last and rejects a different author', async () => {
    await openRoom(room, { ...chat('60'), conversation_id: 'one' })
    await saveEvents(room, (await position(room))!, [wire('13', recall('12'), 'application/json')], '13', 'forward')
    await saveEvents(room, (await position(room))!, [wire('12', '回填的文字')], '11', 'backward')
    expect(await searchHistory(scope, allowed, '回填')).toEqual([])
    await saveEvents(room, (await position(room))!, [
      wire('14', '保留的文字'), { ...wire('15', recall('14'), 'application/json'), account_id: bob.account },
    ], '15', 'forward')
    expect((await searchHistory(scope, allowed, '保留')).map((hit) => hit.seq)).toEqual(['14'])
    await clearCachedChats(owner)
    expect(await searchHistory(scope, allowed, '保留')).toEqual([])
  })

  it('counts incoming messages, preserves an offline read, and reconciles a newer read from another device', async () => {
    await openRoom(room, one)
    await saveEvents(room, (await position(room))!, [wire('1', '收到一'), wire('2', '收到二'),
      { ...wire('3', '我的另一台设备'), account_id: identity.account }, wire('4', recall('1'), 'application/json'),
    ], '4', 'forward')
    expect((await readingState(identity, [one])).counts.one).toBe(1)
    await noteRead(room, '2')
    await noteRead(room, '1')
    await db.close(); await db.open()
    const local = await readingState(identity, [one])
    expect(local.counts.one).toBe(0)
    expect(local.pending).toEqual([{ room, through: '2', pending: 1 }])
    await confirmRead(room, '1')
    expect((await readingState(identity, [one])).pending.length).toBe(1)
    await confirmRead(room, '4')
    expect((await readingState(identity, [one])).through.one).toBe('4')
    expect((await readingState(identity, [{ ...one, read_seq: '5' }])).through.one).toBe('5')
    await forgetRoom(room)
    expect(await db.readPositions.get(room)).toBeUndefined()
  })
})
