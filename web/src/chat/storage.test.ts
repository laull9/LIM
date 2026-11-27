import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import Dexie from 'dexie'
import {
  clearCachedChats, db, forgetRoom, markVoiceListened, openRoom, position,
  readListenedVoices, readRoomPreviews, saveEvents, setFloor,
} from './storage'
import type { SavedMessage } from './storage'
import { projectTimeline } from './rich-message'
import { toBase64 } from './protocol'
import type { Conversation, WireEvent } from './protocol'

const room = 'gen/device/one'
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
  await db.delete()
  await db.open()
})

describe('indexed previews', () => {
  it('retains the latest displayable message across backward pages, conflicts and cleanup', async () => {
    await openRoom(room, chat('60'))
    const initial = (await position(room))!
    expect(initial.after).toBe('12')
    await saveEvents(room, initial, [wire('13', '新消息'), wire('14', recall('5'), 'application/json')], '14', 'forward')
    expect(await readRoomPreviews('gen/device')).toEqual({ one: '新消息' })
    expect(await readRoomPreviews('gen/other-device')).toEqual({})
    const updated = (await position(room))!
    expect(await saveEvents(room, initial, [wire('13', '过期重试')], '13', 'forward')).toBe(false)
    await saveEvents(room, updated, [wire('12', '旧消息')], '11', 'backward')
    expect(await readRoomPreviews('gen/device')).toEqual({ one: '新消息' })
    await setFloor(room, '12')
    expect(await readRoomPreviews('gen/device')).toEqual({ one: '新消息' })
    await setFloor(room, '14')
    expect(await readRoomPreviews('gen/device')).toEqual({})
    await saveEvents(room, (await position(room))!, [wire('15', '待移除')], '15', 'forward')
    await forgetRoom(room)
    expect(await readRoomPreviews('gen/device')).toEqual({})
    await openRoom(room, chat('0'))
    await saveEvents(room, (await position(room))!, [wire('1', '待清除')], '1', 'forward')
    await clearCachedChats()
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
    expect(await readRoomPreviews('gen/device')).toEqual({ one: '旧缓存' })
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
    await clearCachedChats()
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
    expect(db.verno).toBe(4)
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
