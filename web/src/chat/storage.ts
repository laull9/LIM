import Dexie from 'dexie'
import type { EntityTable, Table } from 'dexie'
import { decodeBody } from './protocol'
import type { PrivateKeyPackage } from 'ts-mls'
import type { CommitRequest, Conversation, ConversationRequest, Identity, PublishedIdentity, SendContentType, WireEvent } from './protocol'
import { isControlPayload, parseRichMessage, sameAuthor, searchableText, summarizeContent } from './rich-message'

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
export type RoomPreviews = Record<string, Pick<RoomPreview, 'summary' | 'updatedAt'>>

export interface LocalIdentity {
  key: string
  root?: CryptoKey
  signing: { signKey: Uint8Array; publicKey: Uint8Array }
  published: PublishedIdentity
  packages: Record<string, {
    publicBytes: Uint8Array<ArrayBuffer>; privateKeys: PrivateKeyPackage; expiresAt: number; uploaded: boolean
    keyPackageRef?: string
  }>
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

interface HistoryEntry {
  room: string
  scope: string
  order: string
  seq: string
  author: string
  text: string
  at: number
  terms: string[]
}
type Recall = Pick<SavedMessage, 'room' | 'order' | 'device' | 'account'> & { target: string }
export interface ReadPosition { room: string; through: string; pending: number }
export interface HistoryHit { room: string; seq: string; at: number; snippet: string }

export const db = new Dexie('lim-web') as Dexie & {
  historyIndex: Table<HistoryEntry, [string, string]>
  recalls: Table<Recall, [string, string]>
  readPositions: EntityTable<ReadPosition, 'room'>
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
})

db.version(4).stores({ listenedVoices: '[room+seq], room' })

db.version(5).stores({}).upgrade(async () => {
  for (const room of await db.cursors.toCollection().primaryKeys()) await rebuildPreview(room)
})

db.version(6).stores({
  historyIndex: '[room+order], [room+author+order], [scope+at], *terms',
  recalls: '[room+order], [room+target]',
  readPositions: 'room',
}).upgrade(async () => {
  for (const room of await db.cursors.toCollection().primaryKeys()) {
    let start = ''
    for (;;) {
      const rows = await db.messages.where('[room+order]').between([room, start], [room, Dexie.maxKey], false, true).limit(128).toArray()
      if (!rows.length) break
      await indexMessages(room, rows, false)
      start = rows[rows.length - 1].order
    }
  }
})

// Index two-character fragments so substring lookup also works for Chinese and filenames.
// Very long, varied messages share one fallback bucket to bound per-message index growth.
function searchTerms(scope: string, text: string) {
  const folded = text.toLowerCase()
  const terms = new Set<string>()
  for (let i = 0; i + 1 < folded.length; i++) {
    terms.add(scope + ':' + folded.slice(i, i + 2))
    if (terms.size > 192) return [scope + ':long']
  }
  return [...terms]
}

async function indexMessages(room: string, rows: SavedMessage[], backward: boolean) {
  if (!rows.length) return
  const scope = room.slice(0, room.lastIndexOf('/'))
  const entries: HistoryEntry[] = []
  const recalls: Recall[] = []
  for (const row of rows) {
    const rich = parseRichMessage(row.type, row.text)
    if (rich && isControlPayload(rich)) {
      if (rich.kind === 'recall' && BigInt(rich.targetSeq) < BigInt(row.seq)) {
        recalls.push({ room, target: order(rich.targetSeq), order: row.order, account: row.account, device: row.device })
      }
      continue
    }
    const text = searchableText(row.text, rich)
    entries.push({ room, scope, order: row.order, seq: row.seq, author: rich?.kind === 'system' ? 'system' : row.account ?? row.device,
      at: row.receivedAt ?? rich?.ts ?? 0, text, terms: searchTerms(scope, text) })
  }
  if (entries.length) await db.historyIndex.bulkPut(entries)
  if (recalls.length) await db.recalls.bulkPut(recalls)
  if (backward && entries.length) {
    recalls.push(...await db.recalls.where('[room+target]').anyOf(entries.map((entry) => [room, entry.order])).toArray())
  }
  if (recalls.length) {
    const targets = await db.messages.bulkGet(recalls.map((recall) => [room, recall.target]))
    const removed: [string, string][] = []
    recalls.forEach((recall, i) => {
      const target = targets[i]
      if (target && sameAuthor(target, recall)) removed.push([room, recall.target])
    })
    await db.historyIndex.bulkDelete(removed)
  }
}

export async function searchHistory(scope: string, allowed: ReadonlySet<string>, query: string, limit = 50) {
  const needle = query.trim().toLowerCase()
  const hits: HistoryHit[] = []
  if (!needle || !allowed.size) return hits
  const index = db.historyIndex
  const rows = needle.length > 1 ? index.where('terms').anyOf([scope + ':' + needle.slice(0, 2), scope + ':long'])
    : index.where('[scope+at]').between([scope, Dexie.minKey], [scope, Dexie.maxKey]).reverse()
  const matches = rows.filter((row) => allowed.has(row.room.slice(scope.length + 1)) && row.text.toLowerCase().includes(needle))
  await (needle.length > 1 ? matches : matches.limit(limit)).each((row) => {
    const pos = row.text.toLowerCase().indexOf(needle)
    const start = Math.max(0, pos - 28)
    const snippet = (start ? '…' : '') + row.text.slice(start, pos + Math.min(needle.length, 60) + 64).replace(/\s+/g, ' ')
    hits.push({ room: row.room.slice(scope.length + 1), seq: row.seq, at: row.at, snippet })
    if (hits.length >= 2 * limit) { hits.sort((a, b) => b.at - a.at); hits.length = limit }
  })
  return hits.sort((a, b) => b.at - a.at).slice(0, limit)
}

export async function readingState(identity: Identity, rooms: Conversation[]) {
  const counts: Record<string, number> = {}
  const through: Record<string, string> = {}
  const pending: ReadPosition[] = []
  await db.transaction('r', db.readPositions, db.historyIndex, db.cursors, async () => {
    const keys = rooms.map((entry) => roomKey(identity, entry.conversation_id))
    const [locals, cursors] = await Promise.all([db.readPositions.bulkGet(keys), db.cursors.bulkGet(keys)])
    await Promise.all(rooms.map(async (entry, i) => {
      const id = entry.conversation_id
      const room = roomKey(identity, id)
      const local = locals[i]
      const remote = entry.read_seq ?? entry.after
      const seq = local && BigInt(local.through) > BigInt(remote) ? local.through : remote
      through[id] = seq
      if (local?.pending && entry.read_seq !== undefined) pending.push(local)
      if (entry.kind === 'self' || !cursors[i] || BigInt(cursors[i].after) <= BigInt(seq)) {
        counts[id] = 0
        return
      }
      const lower = order(seq)
      const index = db.historyIndex
      const [all, ownAccount, ownDevice] = await Promise.all([
        index.where('[room+order]').between([room, lower], [room, Dexie.maxKey], false, true).count(),
        ...[identity.account, identity.device].map((author) => index.where('[room+author+order]')
          .between([room, author, lower], [room, author, Dexie.maxKey], false, true).count()),
      ])
      counts[id] = Math.max(0, all - ownAccount - (identity.account === identity.device ? 0 : ownDevice))
    }))
  })
  return { through, counts, pending }
}

export function noteRead(room: string, through: string) {
  return db.transaction('rw', db.readPositions, db.cursors, async () => {
    if (!await db.cursors.get(room)) return
    const old = await db.readPositions.get(room)
    if (!old || BigInt(through) > BigInt(old.through)) await db.readPositions.put({ room, through, pending: 1 })
  })
}

export function confirmRead(room: string, through: string) {
  return db.transaction('rw', db.readPositions, async () => {
    const local = await db.readPositions.get(room)
    if (local?.pending && BigInt(through) >= BigInt(local.through)) await db.readPositions.put({ room, through, pending: 0 })
  })
}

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

async function rebuildPreview(room: string) {
  const recalls = new Map<string, SavedMessage[]>()
  let summary = ''
  const latest = await history(room).reverse().filter((row) => {
    const rich = parseRichMessage(row.type, row.text)
    if (rich?.kind === 'recall') {
      const authors = recalls.get(rich.targetSeq) ?? []
      authors.push(row)
      recalls.set(rich.targetSeq, authors)
      return false
    }
    summary = summarizeContent(row.type, row.text, rich) ?? ''
    if (!summary) return false
    if (recalls.get(row.seq)?.some((recall) => sameAuthor(row, recall))) summary = '此消息已撤回'
    return true
  }).first()
  if (latest) {
    const previous = latest.receivedAt === undefined ? await db.previews.get(room) : undefined
    const updatedAt = latest.receivedAt ?? (previous?.seq === latest.seq ? previous.updatedAt : 0)
    await db.previews.put({ room, seq: latest.seq, summary, updatedAt })
  } else {
    await db.previews.delete(room)
  }
}

async function updatePreview(room: string, messages: SavedMessage[], direction: 'forward' | 'backward') {
  if (!messages.length) return
  const existing = await db.previews.get(room)
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (existing && BigInt(message.seq) <= BigInt(existing.seq)) return
    const rich = parseRichMessage(message.type, message.text)
    // A later control event can already be cached when backfilling older pages.
    if (rich?.kind === 'recall' || direction === 'backward') return rebuildPreview(room)
    const summary = summarizeContent(message.type, message.text, rich)
    if (!summary) continue
    await db.previews.put({ room, summary, seq: message.seq, updatedAt: message.receivedAt ?? Date.now() })
    return
  }
}

export const roomKey = (identity: Identity, id: string) => `${identity.generation}/${identity.device}/${id}`
export const trustScope = (identity: Pick<Identity, 'account' | 'device'>) => `${identity.account}/${identity.device}`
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
  return db.transaction('rw', [db.cursors, db.messages, db.outbox, db.previews, db.listenedVoices, db.historyIndex, db.recalls], async () => {
    const current = await db.cursors.get(room)
    if (!current) {
      const recent = recentBoundary(conversation.after, conversation.last_seq)
      const read = conversation.read_seq
      const boundary = conversation.profile === 'mls' ? conversation.after
        : read !== undefined && BigInt(read) < BigInt(recent) && BigInt(read) >= BigInt(conversation.after) ? read : recent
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
  for (const table of [db.messages, db.historyIndex, db.recalls]) {
    await table.where('[room+order]').between([room, Dexie.minKey], [room, order(floor)], true, true).delete()
  }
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
  return db.transaction('rw', [db.cursors, db.mlsGroups, db.messages, db.outbox, db.previews, db.listenedVoices, db.historyIndex, db.recalls], async () => {
    const cursor = await db.cursors.get(room)
    const latest = await db.mlsGroups.get(room)
    if (!cursor || latest?.revision !== group.revision) return
    if (BigInt(cursor.after) < BigInt(group.seq)) {
      await advanceFloor(cursor, group.seq)
    }
  })
}

export function setFloor(room: string, floor: string) {
  return db.transaction('rw', [db.cursors, db.messages, db.outbox, db.previews, db.listenedVoices, db.historyIndex, db.recalls], async () => {
    const cursor = await db.cursors.get(room)
    if (cursor && BigInt(floor) > BigInt(cursor.floor)) await advanceFloor(cursor, floor)
  })
}

export async function readDirectory(scope: string) {
  const rows = await db.conversations.where('scope').equals(scope).toArray()
  return rows.map((row) => row.conversation)
}

export function saveDirectory(scope: string, conversations: Conversation[]) {
  return db.transaction('rw', [db.conversations, db.messages, db.cursors, db.outbox, db.previews, db.mlsGroups,
    db.mlsTitles, db.listenedVoices, db.historyIndex, db.recalls, db.readPositions], async () => {
    const allowed = new Set(conversations.map((entry) => entry.conversation_id))
    const previous = await db.conversations.where('scope').equals(scope).primaryKeys()
    for (const [, id] of previous) if (!allowed.has(id)) await forgetRoom(scope + '/' + id)
    await db.conversations.where('scope').equals(scope).delete()
    await db.conversations.bulkPut(conversations.map((conversation) => ({
      scope,
      id: conversation.conversation_id,
      conversation,
    })))
  })
}

export async function clearCachedChats(identity: Pick<Identity, 'account' | 'device'>) {
  const belongsToDevice = (key: unknown) => typeof key === 'string' && key.split('/', 2)[1] === identity.device
  await db.transaction('rw', db.tables, async () => {
    // Directory and room keys include the recovery generation. Remove this device's
    // old generations as well, walking distinct index keys instead of message bodies.
    for (const [table, index] of [
      [db.historyIndex, 'room'], [db.recalls, 'room'], [db.readPositions, 'room'],
      [db.cursors, 'room'], [db.messages, 'room'], [db.listenedVoices, 'room'],
      [db.outbox, 'room'], [db.previews, 'room'], [db.mlsGroups, 'room'], [db.mlsTitles, 'room'],
      [db.conversations, 'scope'], [db.mlsCreations, 'key'],
    ] as const) {
      const keys = (await table.orderBy(index).uniqueKeys()).filter(belongsToDevice)
      if (keys.length) await table.where(index).anyOf(keys).delete()
    }
    const key = trustScope(identity)
    await db.trustedContacts.where('scope').equals(key).delete()
    await db.mlsIdentities.delete(key)
    await db.mlsEnrollment.delete(key)
  })
  const drafts = globalThis.localStorage
  for (let i = (drafts?.length ?? 0) - 1; i >= 0; i--) {
    const key = drafts.key(i)
    if (key?.startsWith('lim.draft.') && belongsToDevice(key.slice('lim.draft.'.length))) drafts.removeItem(key)
  }
}

export function readTimeline(room: string) {
  return db.transaction('r', db.messages, db.cursors, db.outbox, async () => {
    const [messages, cursor, pending] = await Promise.all([
      history(room).toArray(),
      db.cursors.get(room),
      db.outbox.where('room').equals(room).sortBy('queuedAt'),
    ])
    return { messages, cursor, pending }
  })
}

export async function readRoomPreviews(scope: string): Promise<RoomPreviews> {
  const prefix = `${scope}/`
  const rows = await db.previews.where('room').startsWith(prefix).toArray()
  const previews: RoomPreviews = {}
  for (const { room, summary, updatedAt } of rows) previews[room.slice(prefix.length)] = { summary, updatedAt }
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
    receivedAt: event.created_at === undefined ? receivedAt : event.created_at * 1000,
  }))
  return db.transaction('rw', [db.messages, db.cursors, db.outbox, db.previews, db.mlsGroups, db.historyIndex, db.recalls], async () => {
    const cursor = await db.cursors.get(room)
    const field = direction === 'forward' ? 'after' : 'before'
    if (!cursor || cursor.floor !== expected.floor || cursor[field] !== expected[field]) return false
    if (mls) {
      const previous = await db.mlsGroups.get(room)
      if (previous?.revision !== mls.before.revision || mls.after.seq !== boundary) return false
      await db.mlsGroups.put(mls.after)
    }
    await db.messages.bulkPut(messages)
    await indexMessages(room, messages, direction === 'backward')
    await updatePreview(room, messages, direction)
    const ownDevice = room.split('/')[1]
    const arrivedIds = messages.filter((item) => item.device === ownDevice).map((item) => item.id)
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
  await db.transaction('rw', [db.messages, db.cursors, db.outbox, db.previews, db.mlsGroups, db.mlsTitles, db.listenedVoices, db.historyIndex, db.recalls, db.readPositions], async () => {
    await history(room).delete()
    await db.historyIndex.where('room').equals(room).delete()
    await db.recalls.where('room').equals(room).delete()
    await db.readPositions.delete(room)
    await db.listenedVoices.where('room').equals(room).delete()
    await db.previews.delete(room)
    await db.mlsGroups.delete(room)
    await db.mlsTitles.delete(room)
    await db.cursors.delete(room)
    await db.outbox.where('room').equals(room).delete()
  })
}
