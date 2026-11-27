import Dexie from 'dexie'
import type { EntityTable, Table } from 'dexie'
import { decodeBody } from './protocol'
import type { PrivateKeyPackage } from 'ts-mls'
import type { CommitRequest, Conversation, ConversationRequest, Identity, PublishedIdentity, SendContentType, WireEvent } from './protocol'
import { summarizeContent } from './rich-message'

export interface SavedMessage {
  room: string
  order: string
  seq: string
  device: string
  id: string
  type: WireEvent['content_type']
  text: string
  account?: string
  username?: string
  display_name?: string
  receivedAt?: number
}

interface Cursor {
  room: string
  floor: string
  before: string
  after: string
  prepended: number
}

export interface PendingMessage {
  id: string
  room: string
  text: string
  contentType?: SendContentType
  queuedAt: number
  status: 'queued' | 'accepted' | 'failed'
  acceptedSeq?: string
  issue?: string
  encrypted?: { groupInstanceId: string; epoch: string; bytes: Uint8Array<ArrayBuffer> }
  profile?: Conversation['profile']
}

interface RoomPreview {
  room: string
  summary: string
  seq: string
  updatedAt: number
}

export interface LocalIdentity {
  key: string
  root?: CryptoKey
  signing: { signKey: Uint8Array; publicKey: Uint8Array }
  published: PublishedIdentity
  packages: Record<string, { publicBytes: Uint8Array<ArrayBuffer>; privateKeys: PrivateKeyPackage; expiresAt: number; uploaded: boolean }>
}

export interface MlsGroup {
  room: string
  groupInstanceId: string
  epoch: string
  seq: string
  state: Uint8Array<ArrayBuffer>
  revision: string
  updatedAt: number
  title?: string
  failure?: { seq: string; kind: 'mls_invalid_event' }
  pendingCommit?: { body: CommitRequest; state: Uint8Array<ArrayBuffer> }
}

export interface MlsCreation {
  key: string
  request: ConversationRequest
  state: Uint8Array<ArrayBuffer>
  title?: string
}

export interface TrustedContact {
  key: string
  scope: string
  account: string
  fingerprint: string
  state: 'tofu' | 'verified' | 'changed'
}

interface ListenedVoice {
  room: string
  seq: string
}

interface CachedConversation {
  scope: string
  id: string
  conversation: Conversation
}

export const db = new Dexie('lim-web') as Dexie & {
  cursors: EntityTable<Cursor, 'room'>
  messages: Table<SavedMessage, [string, string]>
  outbox: EntityTable<PendingMessage, 'id'>
  conversations: Table<CachedConversation, [string, string]>
  listenedVoices: Table<ListenedVoice, [string, string]>
  previews: EntityTable<RoomPreview, 'room'>
  mlsIdentities: Table<LocalIdentity, string>
  mlsEnrollment: Table<{ key: string; signing: LocalIdentity['signing'] }, string>
  mlsGroups: EntityTable<MlsGroup, 'room'>
  mlsCreations: Table<MlsCreation, string>
  mlsTitles: Table<{ room: string; title: string }, string>
  trustedContacts: Table<TrustedContact, string>
}

db.version(1).stores({
  cursors: 'room',
  messages: '[room+order]',
  outbox: 'id, room',
})

db.version(2).stores({
  cursors: 'room',
  messages: '[room+order]',
  outbox: 'id, room',
  conversations: '[scope+id], scope',
})

const order = (seq: string) => seq.padStart(19, '0')
const history = (room: string) => db.messages.where('[room+order]')
  .between([room, Dexie.minKey], [room, Dexie.maxKey], true, true)

db.version(3).stores({
  previews: 'room',
  mlsIdentities: 'key',
  mlsEnrollment: 'key',
  mlsGroups: 'room, groupInstanceId',
  mlsCreations: 'key',
  mlsTitles: 'room',
  trustedContacts: 'key, scope',
}).upgrade(async () => {
  for (const room of await db.cursors.toCollection().primaryKeys()) {
    const latest = await history(room).reverse().filter((row) => Boolean(summarizeContent(row.type, row.text))).first()
    if (latest) await updatePreview(room, [latest])
  }
})

db.version(4).stores({ listenedVoices: '[room+seq], room' })

export async function readListenedVoices(room: string) {
  const keys = await db.listenedVoices.where('room').equals(room).primaryKeys()
  return new Set(keys.map(([, seq]) => seq))
}

export function markVoiceListened(room: string, seq: string) {
  return db.transaction('rw', db.listenedVoices, db.cursors, async () => {
    const cursor = await db.cursors.get(room)
    if (cursor && BigInt(seq) > BigInt(cursor.floor)) await db.listenedVoices.put({ room, seq })
  })
}

async function updatePreview(room: string, messages: SavedMessage[]) {
  const existing = await db.previews.get(room)
  for (const message of [...messages].reverse()) {
    if (existing && BigInt(message.seq) <= BigInt(existing.seq)) return
    const summary = summarizeContent(message.type, message.text)
    if (!summary) continue
    await db.previews.put({ room, summary, seq: message.seq, updatedAt: message.receivedAt ?? Date.now() })
    return
  }
}

export const roomKey = (identity: Identity, id: string) => `${identity.generation}/${identity.device}/${id}`
export const trustScope = (identity: Identity) => `${identity.account}/${identity.device}`
export const directoryScope = (identity: Identity) => `${identity.generation}/${identity.device}`

export function recentBoundary(floor: string, high: string) {
  const recent = BigInt(high) - 48n
  return (recent > BigInt(floor) ? recent : BigInt(floor)).toString()
}

export async function readMlsTitles(scope: string) {
  const prefix = `${scope}/`
  return Object.fromEntries((await db.mlsTitles.where('room').startsWith(prefix).toArray())
    .map(({ room, title }) => [room.slice(prefix.length), title]))
}

export function readTrust(scope: string) {
  return db.trustedContacts.where('scope').equals(scope).toArray()
}

export function groupPosition(room: string) {
  return db.transaction('r', db.cursors, db.mlsGroups, async () => ({
    cursor: await db.cursors.get(room), group: await db.mlsGroups.get(room),
  }))
}

export function position(room: string) {
  return db.cursors.get(room)
}

export function openRoom(room: string, conversation: Conversation) {
  return db.transaction('rw', db.cursors, db.messages, db.outbox, db.previews, db.listenedVoices, async () => {
    const current = await db.cursors.get(room)
    if (!current) {
      const boundary = conversation.profile === 'mls'
        ? conversation.after : recentBoundary(conversation.after, conversation.last_seq)
      const cursor = { room, floor: conversation.after, before: boundary, after: boundary, prepended: 0 }
      await db.cursors.add(cursor)
    } else if (BigInt(conversation.after) > BigInt(current.floor)) {
      await advanceFloor(current, conversation.after)
    }
  })
}

async function advanceFloor(cursor: Cursor, floor: string) {
  const { room } = cursor
  const boundary = BigInt(floor)
  await db.messages.where('[room+order]').between([room, Dexie.minKey], [room, order(floor)], true, true).delete()
  await db.listenedVoices.where('room').equals(room).and(({ seq }) => BigInt(seq) <= boundary).delete()
  const preview = await db.previews.get(room)
  if (preview && BigInt(preview.seq) <= boundary) await db.previews.delete(room)
  await db.outbox.where('room').equals(room)
    .and((item) => item.acceptedSeq !== undefined && BigInt(item.acceptedSeq) <= boundary).delete()
  await db.cursors.put({
    ...cursor,
    floor,
    before: boundary > BigInt(cursor.before) ? floor : cursor.before,
    after: boundary > BigInt(cursor.after) ? floor : cursor.after,
    prepended: 0,
  })
}

export function recordMlsFailure(group: MlsGroup, seq: string) {
  return db.transaction('rw', db.mlsGroups, async () => {
    const latest = await db.mlsGroups.get(group.room)
    if (latest?.revision === group.revision && latest.failure?.seq !== seq) {
      await db.mlsGroups.update(group.room, { failure: { seq, kind: 'mls_invalid_event' } })
    }
  })
}

export function alignWelcome(room: string, group: MlsGroup) {
  return db.transaction('rw', db.cursors, db.mlsGroups, async () => {
    const cursor = await db.cursors.get(room)
    const latest = await db.mlsGroups.get(room)
    if (!cursor || latest?.revision !== group.revision) return
    if (BigInt(cursor.after) < BigInt(group.seq)) {
      await db.cursors.put({ ...cursor, floor: group.seq, before: group.seq, after: group.seq, prepended: 0 })
    }
  })
}

export function setFloor(room: string, floor: string) {
  return db.transaction('rw', db.cursors, db.messages, db.outbox, db.previews, db.listenedVoices, async () => {
    const cursor = await db.cursors.get(room)
    if (cursor && BigInt(floor) > BigInt(cursor.floor)) await advanceFloor(cursor, floor)
  })
}

export async function readDirectory(scope: string) {
  const rows = await db.conversations.where('scope').equals(scope).toArray()
  return rows.map((row) => row.conversation)
}

export function saveDirectory(scope: string, conversations: Conversation[]) {
  return db.transaction('rw', db.conversations, async () => {
    await db.conversations.where('scope').equals(scope).delete()
    await db.conversations.bulkPut(conversations.map((conversation) => ({
      scope,
      id: conversation.conversation_id,
      conversation,
    })))
  })
}

export function clearCachedChats() {
  return db.transaction('rw', db.tables, async () => {
    await Promise.all(db.tables.map((table) => table.clear()))
  })
}

export function readTimeline(room: string) {
  return db.transaction('r', db.messages, db.cursors, db.outbox, db.previews, db.mlsGroups, async () => {
    const [messages, cursor, pending] = await Promise.all([
      history(room).toArray(),
      db.cursors.get(room),
      db.outbox.where('room').equals(room).sortBy('queuedAt'),
    ])
    return { messages, cursor, pending }
  })
}

export async function readRoomPreviews(scope: string): Promise<Record<string, string>> {
  const prefix = `${scope}/`
  const rows = await db.previews.where('room').startsWith(prefix).toArray()
  const previews: Record<string, string> = {}
  for (const row of rows) previews[row.room.slice(prefix.length)] = row.summary
  return previews
}

export function readAllQueued(scope: string) {
  const prefix = `${scope}/`
  return db.outbox.where('room').startsWith(prefix).sortBy('queuedAt')
}

export function saveEvents(
  room: string,
  expected: Cursor,
  events: WireEvent[],
  boundary: string,
  direction: 'forward' | 'backward',
  decoded?: SavedMessage[],
  mls?: { before: MlsGroup; after: MlsGroup },
) {
  const receivedAt = Date.now()
  const messages = decoded ?? events.map((event) => ({
    room,
    order: order(event.seq),
    seq: event.seq,
    device: event.device_id,
    id: event.client_message_id,
    type: event.content_type,
    text: decodeBody(event),
    account: event.account_id,
    username: event.username,
    display_name: event.display_name,
    receivedAt,
  }))
  return db.transaction('rw', db.messages, db.cursors, db.outbox, db.previews, db.mlsGroups, async () => {
    const cursor = await db.cursors.get(room)
    const field = direction === 'forward' ? 'after' : 'before'
    if (!cursor || cursor.floor !== expected.floor || cursor[field] !== expected[field]) return false
    if (mls) {
      const previous = await db.mlsGroups.get(room)
      if (previous?.revision !== mls.before.revision || mls.after.seq !== boundary) return false
      await db.mlsGroups.put(mls.after)
    }
    await db.messages.bulkPut(messages)
    await updatePreview(room, messages)
    const ownDevice = mls ? room.split('/')[1] : undefined
    const arrivedIds = messages.filter((item) => !ownDevice || item.device === ownDevice).map((item) => item.id)
    if (arrivedIds.length) {
      await db.outbox.where('id').anyOf(arrivedIds).and((item) => item.room === room).delete()
    }
    await db.cursors.put({
      ...cursor,
      [field]: boundary,
      prepended: direction === 'backward' ? cursor.prepended + messages.length : cursor.prepended,
    })
    return true
  })
}

export async function enqueue(
  room: string, text: string, contentType: SendContentType = 'text/plain', profile?: Conversation['profile'],
) {
  await db.outbox.add({
    id: crypto.randomUUID(),
    room,
    text,
    contentType,
    profile,
    queuedAt: Date.now(),
    status: 'queued',
  })
}

export function acknowledge(room: string, id: string, seq: string) {
  return db.transaction('rw', db.cursors, db.outbox, async () => {
    const cursor = await db.cursors.get(room)
    if (cursor && BigInt(seq) <= BigInt(cursor.floor)) {
      await db.outbox.delete(id)
    } else {
      await db.outbox.update(id, { status: 'accepted', acceptedSeq: seq })
    }
  })
}

export async function markFailed(id: string, issue: string) {
  await db.outbox.update(id, { status: 'failed', issue })
}

export async function retryPending(id: string) {
  const item = await db.outbox.get(id)
  if (!item) return
  await db.outbox.update(id, { status: 'queued', issue: undefined })
}

export async function deletePending(id: string) {
  await db.outbox.delete(id)
}

export async function forgetRoom(room: string) {
  await db.transaction('rw', [db.messages, db.cursors, db.outbox, db.previews, db.mlsGroups, db.mlsTitles, db.listenedVoices], async () => {
    await history(room).delete()
    await db.listenedVoices.where('room').equals(room).delete()
    await db.previews.delete(room)
    await db.mlsGroups.delete(room)
    await db.mlsTitles.delete(room)
    await db.cursors.delete(room)
    await db.outbox.where('room').equals(room).delete()
  })
}
