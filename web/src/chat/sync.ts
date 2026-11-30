import { decodePayload, delay, explain, LimError, sessionEnded } from './protocol'
import type { BinaryEvent, Conversation, Identity, LimClient, SendRecord, WireEvent } from './protocol'
import {
  acknowledge, alignWelcome, groupPosition, markFailed, openRoom, position, recentBoundary, saveEvents, setFloor,
} from './storage'
import type { PendingMessage, SavedMessage } from './storage'
import type { MlsClient } from './mls'

export type SyncStatus = { state: 'loading' | 'online' | 'offline' | 'blocked'; detail?: string }

export interface RoomConnection {
  client: LimClient
  identity: Identity
  conversation: Conversation
  room: string
  mls: MlsClient
}

const supportsLegacy = (error: unknown) => error instanceof LimError && error.kind === 'unsupported_endpoint'

function decodeHost({ header, payload }: BinaryEvent, room: string, conversation: Conversation): SavedMessage {
  if (header.profile !== 'host' || header.content_type === 'mls') throw new LimError('invalid_response')
  const member = conversation.members?.find((entry) => entry.account === header.account_id)
  return {
    room, order: header.conversation_seq.padStart(19, '0'), seq: header.conversation_seq,
    device: header.device_id, id: header.client_message_id, account: header.account_id,
    type: header.content_type, text: decodePayload(header.content_type, payload),
    username: header.username ?? member?.username, display_name: header.display_name ?? member?.display_name,
    receivedAt: header.created_at === undefined ? Date.now() : header.created_at * 1000,
  }
}

export async function synchronizeOnce(connection: RoomConnection, signal: AbortSignal, high?: string) {
  const { client, identity, conversation, room, mls } = connection
  const id = conversation.conversation_id
  const isMls = conversation.profile === 'mls'
  await openRoom(room, conversation)
  let upTo = high
  while (!signal.aborted) {
    if (isMls) await alignWelcome(room, await mls.ensureGroup(conversation, signal))
    const { group, cursor } = isMls ? await groupPosition(room) : { group: undefined, cursor: await position(room) }
    if (!cursor || (upTo !== undefined && BigInt(cursor.after) >= BigInt(upTo))) return
    if (isMls && group?.seq !== cursor.after) throw new LimError('mls_state_unavailable')
    try {
      const binary = await client.eventsBinary(identity.generation, id, cursor.after, upTo, signal)
        .catch((error: unknown) => {
          if (isMls || !supportsLegacy(error)) throw error
          return undefined
        })
      if (binary) {
        signal.throwIfAborted()
        if (!binary.events.length) {
          if (group?.failure) throw new LimError('mls_invalid_event')
          return
        }
        const next = group ? await mls.apply(conversation, group, binary.events, signal) : undefined
        const decoded = next?.decoded ?? binary.events.map((entry) => decodeHost(entry, room, conversation))
        signal.throwIfAborted()
        const saved = await saveEvents(room, cursor, [], binary.next_after, 'forward', decoded, next)
        if (saved && binary.next_after === binary.up_to) return
        upTo = binary.up_to
      } else {
        const page = await client.events(identity.generation, id, cursor.after, upTo, signal)
        signal.throwIfAborted()
        const saved = await saveEvents(room, cursor, page.events, page.next_after, 'forward')
        if (saved && page.next_after === page.up_to) return
        upTo = page.up_to
      }
    } catch (error) {
      if (!signal.aborted && error instanceof LimError && error.kind === 'cursor_expired' && error.sequence) {
        if (group) throw new LimError('mls_state_unavailable')
        await setFloor(room, error.sequence)
        continue
      }
      throw error
    }
  }
}

export async function synchronizeRoom(
  connection: RoomConnection,
  signal: AbortSignal,
  status: (value: SyncStatus) => void,
  fail: (error: unknown) => void,
  realtime = false,
) {
  const { client, identity, conversation, room } = connection
  let retryMs = 1000
  while (!signal.aborted) {
    try {
      await synchronizeOnce(connection, signal)
      signal.throwIfAborted()
      status({ state: 'online' })
      if (realtime) return
      retryMs = 1000
      while (!signal.aborted) {
        const cursor = await position(room)
        if (!cursor) return
        try {
          if (await client.wait(identity.generation, conversation.conversation_id, cursor.after, signal)) break
        } catch (error) {
          if (!supportsLegacy(error)) throw error
          await delay(3000, signal)
          break
        }
      }
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof LimError && error.kind === 'cursor_expired' && error.sequence) {
        if (conversation.profile === 'mls') throw new LimError('mls_state_unavailable')
        await setFloor(room, error.sequence)
        continue
      }
      if (!(error instanceof LimError) || !error.retryable) {
        status({ state: 'blocked', detail: explain(error) })
        fail(error)
        return
      }
      status({ state: 'offline', detail: explain(error) })
      await delay(retryMs, signal)
      retryMs = Math.min(retryMs * 2, 8000)
    }
  }
}

export async function loadOlder(connection: RoomConnection, signal: AbortSignal) {
  const { client, identity, conversation, room } = connection
  const cursor = await position(room)
  if (!cursor || cursor.before === cursor.floor || conversation.profile === 'mls') return
  const boundary = recentBoundary(cursor.floor, cursor.before)
  let after = boundary
  const legacy: WireEvent[] = []
  const decoded: SavedMessage[] = []
  try {
    while (after !== cursor.before) {
      const binary = await client.eventsBinary(identity.generation, conversation.conversation_id, after, cursor.before, signal)
        .catch((error: unknown) => {
          if (!supportsLegacy(error)) throw error
          return undefined
        })
      if (binary) {
        decoded.push(...binary.events.map((event) => decodeHost(event, room, conversation)))
        after = binary.next_after
      } else {
        const page = await client.events(identity.generation, conversation.conversation_id, after, cursor.before, signal)
        legacy.push(...page.events)
        after = page.next_after
      }
    }
    signal.throwIfAborted()
    if (decoded.length && legacy.length) throw new LimError('invalid_response')
    await saveEvents(room, cursor, legacy, boundary, 'backward', decoded.length ? decoded : undefined)
  } catch (error) {
    if (!signal.aborted && error instanceof LimError && error.kind === 'cursor_expired' && error.sequence) {
      await setFloor(room, error.sequence)
    }
    throw error
  }
}

export async function deliver(
  connection: RoomConnection,
  message: PendingMessage,
  signal: AbortSignal,
  fail: (error: unknown) => void,
) {
  const { client, identity, conversation, mls } = connection
  const contentType = message.contentType ?? 'text/plain'
  let retryMs = 1000
  while (!signal.aborted) {
    let receipt
    try {
      if (message.profile && message.profile !== conversation.profile) throw new LimError('profile_mismatch')
      if (conversation.profile === 'mls') {
        await synchronizeOnce(connection, signal)
        receipt = await mls.send(conversation, message, signal,
          () => synchronizeOnce(connection, signal))
      } else {
        const header: SendRecord = {
          v: 1, type: 'message.send', request_id: message.id, recovery_generation: identity.generation,
          conversation_id: conversation.conversation_id, client_message_id: message.id,
          profile: 'host', content_type: contentType,
        }
        try {
          receipt = await client.sendBinary(header, new TextEncoder().encode(message.text), signal)
        } catch (error) {
          if (!supportsLegacy(error)) throw error
          receipt = await client.send(identity.generation, conversation.conversation_id,
            message.id, message.text, signal, contentType)
        }
      }
    } catch (error) {
      if (signal.aborted) return
      if (sessionEnded(error) || (error instanceof LimError && error.kind === 'not_found_or_forbidden')) {
        fail(error)
        return
      }
      if (!(error instanceof LimError) || (!error.retryable && !['invalid_response', 'rekey_required'].includes(error.kind))) {
        await markFailed(message.id, explain(error))
        return
      }
      await delay(retryMs, signal)
      retryMs = Math.min(retryMs * 2, 8000)
      continue
    }
    if (receipt) await acknowledge(message.room, message.id, receipt.seq)
    return
  }
}
