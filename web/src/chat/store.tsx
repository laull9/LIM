import { useLiveQuery } from 'dexie-react-hooks'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useLocation, useMatch, useNavigate } from 'react-router'
import { ChatContext } from './chat-context'
import type { Chat, ContactSelection, Item, LightboxMedia, NavKey, Workspace } from './chat-context'
import { clearMediaObjectUrls } from './media'
import { MlsClient } from './mls'
import { LimSocket } from './ws'
import { CallController } from './call'
import { useContacts } from './contacts'
import { accountLabel, directPeer, senderLabel } from './naming'
import { explain, LimError, sessionEnded } from './protocol'
import type { Conversation, Identity, LimClient } from './protocol'
import { hasEncryptedAttachments, projectTimeline, searchMessages } from './rich-message'
import type { ProjectedMessage, RichPayload } from './rich-message'
import {
  confirmRead, db, directoryScope, enqueue, noteRead, readingState, forgetRoom, markFailed, readAllQueued, readDirectory,
  readMlsTitles, readRoomPreviews, readTimeline, readTrust, retryPending, roomKey, saveDirectory, trustScope,
} from './storage'
import type { PendingMessage, RoomPreviews } from './storage'
import { deliver, loadOlder, synchronizeOnce, synchronizeRoom } from './sync'
import type { SyncStatus } from './sync'

const LOADING: SyncStatus = { state: 'loading' }
const EMPTY_PENDING: PendingMessage[] = []
const EMPTY_TITLES: Record<string, string> = {}
const EMPTY_PREVIEWS: RoomPreviews = {}
const ENTER_PREF_KEY = 'lim.pref.enterToSend'

function readEnterPref() {
  try {
    return localStorage.getItem(ENTER_PREF_KEY) !== 'false'
  } catch {
    return true
  }
}

/** 真实数据源：会话目录、联系人、本地时间线、富消息归约与服务端同步都收敛在这里。 */
export function ChatProvider({ client, identity, disconnect, onLogout, children }: {
  client: LimClient
  identity: Identity
  disconnect: (issue?: string) => void
  onLogout: () => Promise<void>
  children: ReactNode
}) {
  const navigate = useNavigate()
  const roomId = useMatch('/c/:conversationId')?.params.conversationId
  const scope = directoryScope(identity)
  const room = roomId ? roomKey(identity, roomId) : ''
  const mls = useMemo(() => new MlsClient(client, identity), [client, identity])
  const [socketOnline, setSocketOnline] = useState(false)
  const location = useLocation()
  const target = new URLSearchParams(location.search).get('message')
  const locatedSeq = target && /^[1-9][0-9]{0,18}$/.test(target) ? target : null
  const socketRef = useRef<LimSocket | null>(null)
  const reconcileRef = useRef<(id?: string, high?: string) => void>(() => {})
  const refreshDirectory = useRef<() => void>(() => {})
  const roomIdRef = useRef(roomId)
  const [rooms, setRooms] = useState<Conversation[]>([])
  const [authorizationRequested, setAuthorizationRequested] = useState(false)
  const localIdentityCount = useLiveQuery(() => authorizationRequested
    ? db.mlsIdentities.where('key').equals(trustScope(identity)).count().catch(() => undefined) : 0, [authorizationRequested, identity])
  const [roomsError, setRoomsError] = useState('')
  const [ready, setReady] = useState(false)
  const [nav, setNavState] = useState<NavKey>('chats')
  const visibleRoomId = nav === 'chats' ? roomId : undefined
  const setNav = setNavState
  const [workspace, setWorkspace] = useState<Workspace>('none')
  const [search, setSearch] = useState('')
  const [chatSearchState, setChatSearchState] = useState<{ room: string; open: boolean; query: string }>({
    room: '',
    open: false,
    query: '',
  })
  const [infoOpen, setInfoOpen] = useState(false)
  const [replyState, setReplyState] = useState<{ room: string; value: ProjectedMessage | null }>({
    room: '',
    value: null,
  })
  const [lightbox, setLightbox] = useState<LightboxMedia | null>(null)
  const [enterToSend, setEnterToSendState] = useState(readEnterPref)
  const contactsState = useContacts(client, identity.generation, disconnect)
  const { contacts, blockedAccounts, refreshContacts } = contactsState
  const [contactSelection, selectContact] = useState<ContactSelection | null>(null)
  const remarks = useMemo(() => new Map(contacts.flatMap((entry) =>
    entry.remark?.trim() ? [[entry.account, entry.remark]] : [])), [contacts])
  const [olderBusy, setOlderBusy] = useState(false)
  const [cycle, setCycle] = useState(0)
  const controller = useRef<AbortController | null>(null)
  const delivery = useRef(new Map<string, AbortController>())
  const pumpRef = useRef<() => void>(() => {})
  const remoteLoaded = useRef(false)

  const [sync, setSync] = useState<{ room: string; value: SyncStatus }>({ room: '', value: LOADING })
  const [message, setMessage] = useState<{ room: string; text: string }>({ room: '', text: '' })

  const titles = useLiveQuery(() => readMlsTitles(scope).catch(() => EMPTY_TITLES), [scope])
  const presentedRooms = useMemo(() => rooms.map((entry) => entry.profile === 'mls'
    ? { ...entry, title: titles?.[entry.conversation_id] } : entry), [rooms, titles])
  const trust = useLiveQuery(() => readTrust(trustScope(identity)).catch(() => []), [identity]) ?? []
  const active = presentedRooms.find((entry) => entry.conversation_id === roomId) ?? null
  const conversation = rooms.find((entry) => entry.conversation_id === roomId)
  const connection = useMemo(
    () => (conversation ? { client, identity, conversation, room, mls } : null),
    [client, identity, conversation, room, mls],
  )
  const snapshot = useLiveQuery(async () => ({
    room, value: room ? await readTimeline(room).catch(() => null) : null,
  }), [room, cycle])
  const timeline = snapshot?.room === room ? snapshot.value : undefined
  const pending = useLiveQuery(() => readAllQueued(scope).catch(() => EMPTY_PENDING), [scope]) ?? EMPTY_PENDING
  const previews = useLiveQuery(() => readRoomPreviews(scope).catch(() => EMPTY_PREVIEWS), [scope]) ?? EMPTY_PREVIEWS

  const reading = useLiveQuery(() => readingState(identity, rooms).catch(() => ({
    through: Object.fromEntries(rooms.map((entry) => [entry.conversation_id, entry.read_seq ?? entry.after])),
    counts: {}, pending: [],
  })), [identity, rooms])
  const dirty = JSON.stringify(reading?.pending.map(({ room, through }) => [room, through]) ?? [])
  useEffect(() => {
    if (dirty === '[]') return
    const controller = new AbortController()
    const { signal } = controller
    let timer = 0
    let running = false
    async function flush() {
      if (running || signal.aborted) return
      running = true
      const changes: [string, string][] = JSON.parse(dirty)
      let retry = false
      for (const [key, through] of changes) {
        if (signal.aborted) return
        try {
          const id = key.slice(scope.length + 1)
          const result = await client.markRead(identity.generation, id, through, signal)
          await confirmRead(key, result.read_seq)
        } catch (error) {
          if (signal.aborted) return
          if (sessionEnded(error)) { disconnect(explain(error)); return }
          if (error instanceof LimError && error.kind === 'not_found_or_forbidden') continue
          retry = true
        }
      }
      running = false
      if (retry && !signal.aborted) timer = window.setTimeout(() => void flush(), 10_000)
    }
    const online = () => { clearTimeout(timer); void flush() }
    timer = window.setTimeout(() => void flush(), 300)
    window.addEventListener('online', online)
    return () => { clearTimeout(timer); controller.abort(); window.removeEventListener('online', online) }
  }, [dirty, client, scope, identity.generation, disconnect])
  const readSeq = active && reading?.through[active.conversation_id]
  const markSeen = useCallback((seq: string) => {
    if (room && readSeq != null && BigInt(seq) > BigInt(readSeq)) {
      void noteRead(room, seq).catch(() => setMessage({ room, text: '本机无法保存阅读进度。' }))
    }
  }, [room, readSeq])

  const pendingRef = useRef<PendingMessage[]>(pending)
  const roomsRef = useRef(rooms)
  const clientRef = useRef(client)
  const identityRef = useRef(identity)

  const sendRichMessage = useCallback(async (conversation: Conversation, payload: RichPayload) => {
    if (conversation.profile === 'mls' && !hasEncryptedAttachments(payload)) {
      throw new LimError('mls_attachment_requires_encryption')
    }
    const withTime = { ...payload, ts: payload.ts ?? Date.now() }
    await enqueue(roomKey(identity, conversation.conversation_id), JSON.stringify(withTime), 'application/json', conversation.profile)
    pumpRef.current()
  }, [identity])

  const call = useMemo(() => new CallController({
    deviceId: identity.device,
    iceServers: async (signal) => {
      try {
        return await client.iceServers(identity.generation, signal)
      } catch (error) {
        if (sessionEnded(error)) disconnect(explain(error))
        throw error
      }
    },
  }), [client, identity.device, identity.generation, disconnect])

  useEffect(() => {
    const unsubscribe = call.subscribe(() => client.setCallActive(call.getSnapshot().phase === 'active'))
    return () => {
      unsubscribe()
      client.setCallActive(false)
      clearMediaObjectUrls()
    }
  }, [call, client])

  const status: SyncStatus = sync.room === room ? sync.value : LOADING
  const verified = sync.room === room && sync.value.state === 'online'
  const issue = message.room === room ? message.text : ''
  const storageIssue = timeline === null ? '浏览器无法读取本地消息存储。' : ''
  const trustBlocked = active?.profile === 'mls' && trust.some((contact) =>
    contact.state === 'changed' && active.members?.some((member) => member.account === contact.account))
  const sendIssue = active?.profile !== 'mls' ? '' : trustBlocked ? explain(new LimError('identity_changed'))
    : active.rekey_required ? explain(new LimError('rekey_required')) : status.state === 'blocked' ? status.detail ?? '' : ''
  const timelineReady = timeline !== undefined && timeline !== null && Boolean(room)

  const chatSearchOpen = chatSearchState.room === room && chatSearchState.open
  const chatSearch = chatSearchState.room === room ? chatSearchState.query : ''
  const replyTo = replyState.room === room ? replyState.value : null

  const setChatSearchOpen = useCallback((open: boolean) => {
    setChatSearchState((prev) => ({
      room,
      open,
      query: prev.room === room ? prev.query : '',
    }))
  }, [room])

  const setChatSearch = useCallback((query: string) => {
    setChatSearchState((prev) => ({
      room,
      open: prev.room === room ? prev.open : true,
      query,
    }))
  }, [room])

  const setReplyTo = useCallback((value: ProjectedMessage | null) => {
    setReplyState({ room, value })
  }, [room])

  const setEnterToSend = useCallback((value: boolean) => {
    setEnterToSendState(value)
    try {
      localStorage.setItem(ENTER_PREF_KEY, value ? 'true' : 'false')
    } catch {
      // 忽略禁用存储的浏览器环境。
    }
  }, [])

  /* ── 本地目录：冷启动先显示已经验证过的会话，网络恢复后再对账 ── */
  useEffect(() => {
    let cancelled = false
    remoteLoaded.current = false
    void readDirectory(scope)
      .then((cached) => {
        if (!cancelled && !remoteLoaded.current) {
          setRooms(cached)
          setReady(true)
        }
      })
      .catch(() => {
        if (!cancelled) setReady(true)
      })
    return () => { cancelled = true }
  }, [scope])

  /* ── 目录与联系人：30 秒轮询，页面可见与恢复联网时立即对账 ── */
  useEffect(() => {
    const current = new AbortController()
    const { signal } = current
    let running = false
    let again = false
    let saved: Conversation[] | undefined
    async function load() {
      if (signal.aborted) return
      if (running) {
        again = true
        return
      }
      running = true
      try {
        void refreshContacts()
        const incoming = await client.conversations(identity.generation, signal)
        if (!signal.aborted) {
          // The catalog is validated JSON. Reuse unchanged rooms so an unrelated
          // directory refresh doesn't restart the active room's sync or long poll.
          const previous = roomsRef.current
          const byId = new Map(previous.map((entry) => [entry.conversation_id, entry]))
          const merged = incoming.map((entry) => {
            const old = byId.get(entry.conversation_id)
            return old && JSON.stringify(old) === JSON.stringify(entry) ? old : entry
          })
          const list = previous.length === merged.length && merged.every((entry, i) => entry === previous[i])
            ? previous : merged
          const retained = new Set(list.map((entry) => entry.conversation_id))
          for (const entry of previous) {
            if (!retained.has(entry.conversation_id)) clearMediaObjectUrls(entry.conversation_id)
          }
          setLightbox((current) => current && !retained.has(current.roomId) ? null : current)
          remoteLoaded.current = true
          roomsRef.current = list
          setRooms(list)
          reconcileRef.current()
          setRoomsError('')
          setReady(true)
          if (list !== saved) {
            try {
              await saveDirectory(scope, list)
              saved = list
            } catch {
              if (!signal.aborted) setRoomsError('浏览器无法保存会话目录缓存。')
            }
          }
        }
      } catch (error) {
        if (signal.aborted) return
        if (sessionEnded(error)) disconnect(explain(error))
        else {
          setRoomsError(explain(error))
          setReady(true)
        }
      } finally {
        running = false
        if (again && !signal.aborted) {
          again = false
          void load()
        }
      }
    }
    refreshDirectory.current = () => void load()
    const whenVisible = () => { if (document.visibilityState === 'visible') void load() }
    void load()
    const interval = window.setInterval(whenVisible, 30_000)
    document.addEventListener('visibilitychange', whenVisible)
    window.addEventListener('online', whenVisible)
    return () => {
      current.abort()
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', whenVisible)
      window.removeEventListener('online', whenVisible)
    }
  }, [client, identity.generation, disconnect, cycle, scope, refreshContacts])

  const fail = useCallback((error: unknown, targetRoom: string) => {
    if (sessionEnded(error)) {
      disconnect(explain(error))
      return
    }
    if (error instanceof LimError && error.kind === 'not_found_or_forbidden') {
      controller.current?.abort()
      setSync({ room: targetRoom, value: { state: 'blocked', detail: error.message } })
      setMessage({ room: targetRoom, text: error.message })
      if (targetRoom) {
        void forgetRoom(targetRoom).catch(() => setMessage({ room: targetRoom, text: '浏览器无法清理该会话的本地数据。' }))
      }
    }
  }, [disconnect])

  const globalFail = useCallback((error: unknown, targetRoom: string) => {
    if (sessionEnded(error)) {
      disconnect(explain(error))
      return
    }
    if (error instanceof LimError && error.kind === 'not_found_or_forbidden') {
      const text = explain(error)
      void Promise.all(pendingRef.current
        .filter((item) => item.room === targetRoom && item.status === 'queued')
        .map((item) => markFailed(item.id, text)))
    }
  }, [disconnect])

  useEffect(() => {
    const current = new AbortController()
    const { signal } = current
    const queue = new Map<string, string>()
    const running = new Set<string>()
    const synced = new Map<string, string>()
    const rotationRunning = new Set<string>()
    let started = false

    function drain() {
      if (signal.aborted) return
      for (const [id, high] of queue) {
        if (running.size >= 4) break
        if (running.has(id)) continue
        queue.delete(id)
        const conversation = roomsRef.current.find((entry) => entry.conversation_id === id)
        if (!conversation) continue
        const key = roomKey(identity, id)
        const link = { client, identity, room: key, conversation, mls }
        running.add(id)
        void synchronizeOnce(link, signal, high)
          .then(async () => {
            if (signal.aborted) return
            const previous = synced.get(id)
            if (previous === undefined || BigInt(previous) < BigInt(high)) synced.set(id, high)
            if (conversation.profile === 'mls' && roomIdRef.current === id) {
              await mls.observe(conversation, signal)
              if (signal.aborted) return
            }
            if (roomIdRef.current === id && started) setSync({ room: key, value: { state: 'online' } })
            if (conversation.profile === 'mls' && !conversation.rekey_required && !rotationRunning.has(id)) {
              rotationRunning.add(id)
              void mls.rotate(conversation, signal).then((rotated) => {
                if (rotated && !signal.aborted) refreshDirectory.current()
              }).catch((error: unknown) => {
                if (!signal.aborted && sessionEnded(error)) disconnect(explain(error))
              }).finally(() => rotationRunning.delete(id))
            }
          }).catch((error: unknown) => {
            if (signal.aborted) return
            if (roomIdRef.current === id && started) {
              fail(error, key)
              setSync({ room: key, value: {
                state: error instanceof LimError && error.retryable ? 'offline' : 'blocked', detail: explain(error),
              } })
            } else if (sessionEnded(error)) {
              disconnect(explain(error))
            }
          }).finally(() => {
            running.delete(id)
            drain()
          })
      }
    }

    function enqueueSync(id: string, high: string, force = false) {
      const waiting = queue.get(id)
      if (waiting !== undefined && BigInt(waiting) >= BigInt(high)) return
      const known = synced.get(id)
      if (!force && known !== undefined && BigInt(known) >= BigInt(high)) return
      queue.set(id, high)
    }

    function reconcile(id?: string, high?: string) {
      if (signal.aborted) return
      if (id && high) enqueueSync(id, high)
      else {
        for (const entry of roomsRef.current) {
          enqueueSync(entry.conversation_id, entry.last_seq, entry.profile === 'mls')
        }
      }
      drain()
    }

    const socket = new LimSocket({
      identity, token: () => client.accessToken,
      refreshAccess: (requestSignal, rejected) => client.refreshAccess(requestSignal, rejected),
      onOnline(online) {
        started = online
        if (signal.aborted) return
        setSocketOnline(online)
        if (online) {
          call.signalingRestored()
          refreshDirectory.current()
          reconcile()
        } else {
          call.signalingLost()
        }
      },
      onHint(id, high) {
        const conversation = roomsRef.current.find((entry) => entry.conversation_id === id)
        if (!conversation || (conversation.rekey_required && BigInt(high) > BigInt(conversation.last_seq))) refreshDirectory.current()
        if (!conversation) return
        reconcile(id, high)
      },
      onCatalog: () => refreshDirectory.current(),
      onCall: (frame) => {
        if (frame.type === 'call.invite' && !roomsRef.current.some((entry) => entry.conversation_id === frame.conversation_id)) {
          refreshDirectory.current()
        }
        void call.receive(frame)
      },
      onCallError: (id, error) => call.signalingError(id, error),
      onError: (error) => setRoomsError(explain(error)),
      onSessionEnded: disconnect,
    })
    const unbindCall = call.bindTransport({
      online: () => socket.online,
      send: (frame) => socket.sendCall(frame),
      record: async (id, record) => {
        const conversation = roomsRef.current.find((entry) => entry.conversation_id === id)
          ?? (await client.conversations(identity.generation, signal)).find((entry) => entry.conversation_id === id)
        if (conversation?.kind !== 'direct') throw new LimError('not_found_or_forbidden')
        await sendRichMessage(conversation, { v: 1, lim_msg: true, kind: 'call_record', call: record })
        refreshDirectory.current()
      },
    })
    socketRef.current = socket
    reconcileRef.current = reconcile
    const initialize = () => {
      if (!signal.aborted && navigator.onLine) {
        void mls.initialize(signal).catch((error: unknown) => {
          if (signal.aborted) return
          if (error instanceof LimError && error.kind === 'identity_authorization_required') setAuthorizationRequested(true)
          else if (sessionEnded(error)) disconnect(explain(error))
        })
      }
    }
    queueMicrotask(() => {
      if (!signal.aborted) {
        initialize()
        socket.start()
      }
    })
    const interval = window.setInterval(initialize, 60_000)
    window.addEventListener('online', initialize)
    return () => {
      current.abort()
      window.clearInterval(interval)
      window.removeEventListener('online', initialize)
      unbindCall()
      socket.stop()
      socketRef.current = null
      reconcileRef.current = () => {}
    }
  }, [client, identity, mls, disconnect, fail, call, sendRichMessage])

  useEffect(() => {
    roomIdRef.current = visibleRoomId
    const ordered = [...rooms].sort((a, b) =>
      (previews[b.conversation_id]?.updatedAt ?? 0) - (previews[a.conversation_id]?.updatedAt ?? 0))
    socketRef.current?.setSubscriptions([
      ...(roomId ? [roomId] : []), ...ordered.map((entry) => entry.conversation_id),
    ])
  }, [roomId, rooms, previews, visibleRoomId])

  /* ── 活动会话在推送断开时接管长轮询 ── */
  useEffect(() => {
    if (!connection) return
    const current = new AbortController()
    controller.current = current
    void synchronizeRoom(connection, current.signal, (value) => {
      setSync({ room: connection.room, value })
    }, (error) => fail(error, connection.room), socketOnline).catch((error: unknown) => {
      if (current.signal.aborted) return
      const text = explain(error)
      setSync({ room: connection.room, value: { state: 'blocked', detail: text } })
      setMessage({ room: connection.room, text })
    })
    return () => current.abort()
  }, [connection, fail, cycle, socketOnline])

  /* ── 全局待发队列：不依赖当前打开的会话，每个房间独立串行投递 ── */
  const pump = useCallback(() => {
    if (!ready || navigator.onLine === false) return
    const controllers = delivery.current
    const firstByRoom = new Map<string, PendingMessage>()
    for (const item of pendingRef.current) {
      if (item.status === 'queued' && !firstByRoom.has(item.room)) {
        firstByRoom.set(item.room, item)
      }
    }
    for (const [key, existing] of controllers) {
      if (!firstByRoom.has(key)) {
        existing.abort()
        controllers.delete(key)
      }
    }
    for (const [key, item] of firstByRoom) {
      if (controllers.has(key)) continue
      const conversation = roomsRef.current.find(
        (entry) => roomKey(identityRef.current, entry.conversation_id) === key,
      )
      if (!conversation) continue
      const current = new AbortController()
      controllers.set(key, current)
      void deliver({
        client: clientRef.current,
        identity: identityRef.current,
        conversation,
        room: key,
        mls,
      }, item, current.signal,
      (error) => globalFail(error, key))
        .catch((error: unknown) => {
          if (!current.signal.aborted) globalFail(error, key)
        })
        .finally(() => {
          if (controllers.get(key) === current) {
            controllers.delete(key)
            if (pendingRef.current.some((entry) => entry.room === key && entry.status === 'queued' && entry.id !== item.id)) {
              pendingRef.current = pendingRef.current.filter((entry) => entry.id !== item.id)
              pumpRef.current()
            }          }
        })
    }
  }, [ready, globalFail, mls])
  useEffect(() => {
    pendingRef.current = pending
    roomsRef.current = rooms
    clientRef.current = client
    identityRef.current = identity
    pumpRef.current = pump
    pump()
  }, [pending, rooms, client, identity, pump, cycle, ready])
  useEffect(() => {
    const online = () => pumpRef.current()
    window.addEventListener('online', online)
    return () => window.removeEventListener('online', online)
  }, [])
  useEffect(() => () => {
    delivery.current.forEach((current) => current.abort())
    delivery.current.clear()
  }, [scope])

  const loadOlderMessages = useCallback(() => {
    const signal = controller.current?.signal
    if (!connection || olderBusy || !signal || signal.aborted) return
    setOlderBusy(true)
    setMessage({ room: connection.room, text: '' })
    void loadOlder(connection, signal)
      .catch((error: unknown) => {
        if (signal.aborted) return
        fail(error, connection.room)
        setMessage({ room: connection.room, text: explain(error) })
      })
      .finally(() => setOlderBusy(false))
  }, [connection, olderBusy, fail])

  const send = useCallback(async (text: string) => {
    if (!room || !active) throw new Error('尚未选择会话')
    if (sendIssue) throw new LimError(trustBlocked ? 'identity_changed' : active.rekey_required ? 'rekey_required' : 'mls_invalid_event')
    if (replyTo?.seq) {
      const payload: RichPayload = {
        v: 1,
        lim_msg: true,
        kind: 'text',
        text,
        replyTo: {
          seq: replyTo.seq,
          sender: 'status' in replyTo.raw ? accountLabel(identity) : senderLabel(replyTo.raw),
          preview: replyTo.text.slice(0, 80) || '[富媒体消息]',
        },
        ts: Date.now(),
      }
      await enqueue(room, JSON.stringify(payload), 'application/json', active.profile)
      setReplyTo(null)
    } else {
      await enqueue(room, text, 'text/plain', active.profile)
    }
    pumpRef.current()
  }, [room, active, sendIssue, trustBlocked, replyTo, setReplyTo, identity])

  const sendRich = useCallback(async (payload: RichPayload) => {
    if (!room || !active) throw new Error('尚未选择会话')
    if (sendIssue) throw new LimError(trustBlocked ? 'identity_changed' : active.rekey_required ? 'rekey_required' : 'mls_invalid_event')
    await sendRichMessage(active, payload)
    if (payload.kind !== 'reaction' && payload.kind !== 'poll_vote' && payload.kind !== 'pin' && payload.kind !== 'recall') {
      setReplyTo(null)
    }
  }, [room, active, sendIssue, trustBlocked, setReplyTo, sendRichMessage])

  const items = useMemo<Item[]>(
    () => (timeline ? [...timeline.messages, ...timeline.pending] : []),
    [timeline],
  )
  const ownDisplayName = accountLabel(identity)
  const projected = useMemo(
    () => projectTimeline(items, identity.account, identity.device, ownDisplayName, remarks),
    [items, identity.account, identity.device, ownDisplayName, remarks],
  )
  useEffect(() => {
    if (!roomId) return
    const recalled = new Set<string>()
    for (const message of projected.messages) {
      if (!message.recalled) continue
      const rich = message.rich
      const media = rich?.kind === 'image' ? rich.images : rich?.kind === 'video' ? [rich.video] : []
      for (const item of media) {
        recalled.add(item.mediaId)
        if (item.preview) recalled.add(item.preview.mediaId)
      }
    }
    if (recalled.size) clearMediaObjectUrls(roomId, recalled)
    if (lightbox?.roomId === roomId && recalled.has(lightbox.mediaId)) {
      queueMicrotask(() => setLightbox((current) => current === lightbox ? null : current))
    }
  }, [lightbox, projected.messages, roomId])
  const visibleMessages = useMemo(() => searchMessages(projected.messages, chatSearch), [projected.messages, chatSearch])

  const toggleReaction = useCallback(async (targetSeq: string, emoji: string) => {
    if (!room) return
    const target = projected.bySeq.get(targetSeq)
    const hasMine = target?.reactions.some((r) => r.emoji === emoji && r.accounts.includes(identity.account))
    await sendRich({
      v: 1,
      lim_msg: true,
      kind: 'reaction',
      targetSeq,
      emoji,
      op: hasMine ? 'remove' : 'add',
    })
  }, [room, projected.bySeq, identity.account, sendRich])

  const votePoll = useCallback(async (targetSeq: string, option: number) => {
    if (!room) return
    await sendRich({ v: 1, lim_msg: true, kind: 'poll_vote', targetSeq, option })
  }, [room, sendRich])

  const togglePin = useCallback(async (targetSeq: string, pinned: boolean) => {
    if (!room) return
    await sendRich({ v: 1, lim_msg: true, kind: 'pin', targetSeq, pinned })
  }, [room, sendRich])

  const recallMessage = useCallback(async (targetSeq: string) => {
    if (!room) return
    await sendRich({ v: 1, lim_msg: true, kind: 'recall', targetSeq })
  }, [room, sendRich])

  const retryMessage = useCallback(async (id: string) => {
    await retryPending(id)
    pumpRef.current()
  }, [])

  const createConversation = useCallback(async (
    accounts: string[], title?: string, profile: Conversation['profile'] = 'mls',
  ) => {
    const signal = new AbortController().signal
    let conversation: Conversation
    if (profile === 'mls') conversation = await mls.create(accounts, title, signal)
    else {
      try {
        conversation = await client.createConversation(identity.generation, {
          profile, account_ids: accounts, title, client_create_key: crypto.randomUUID(),
        }, signal)
      } catch (error) {
        if (!(error instanceof LimError) || error.kind !== 'unsupported_endpoint') throw error
        conversation = await client.startConversation(identity.generation, accounts, title, signal)
      }
      if (conversation.profile !== 'host') throw new LimError('invalid_response')
    }
    setRooms((current) => [conversation, ...current.filter((entry) => entry.conversation_id !== conversation.conversation_id)])
    refreshDirectory.current()
    return conversation
  }, [client, identity.generation, mls])

  const openChat = useCallback((id: string, seq?: string) => {
    setNavState('chats')
    setChatSearchState({ room: roomKey(identity, id), open: false, query: '' })
    navigate(`/c/${id}${seq ? `?message=${seq}` : ''}`)
  }, [identity, navigate])

  const createChat = useCallback(async (accounts: string[], title?: string, profile?: Conversation['profile']) => {
    openChat((await createConversation(accounts, title, profile)).conversation_id)
  }, [createConversation, openChat])

  const getDirectChat = useCallback(async (accountId: string) => {
    const existing = roomsRef.current.filter((entry) => directPeer(entry, identity.account)?.account === accountId)
    return existing.find((entry) => entry.profile === 'mls') ?? existing[0] ?? await createConversation([accountId])
  }, [identity.account, createConversation])

  const startDirectChat = useCallback(async (accountId: string) => {
    openChat((await getDirectChat(accountId)).conversation_id)
  }, [getDirectChat, openChat])

  const callUnavailable = (accountId?: string) => {
    if (blockedAccounts.some((account) => account.account === accountId)) return '此联系人已被拉黑。'
    if (!socketOnline) return '实时连接未就绪。'
    return ''
  }

  const startCall = async (target: Conversation | string) => {
    const accountId = typeof target === 'string' ? target : directPeer(target, identity.account)?.account
    const phase = call.getSnapshot().phase
    if (phase !== 'idle' && phase !== 'ended') throw new Error('已有通话正在进行。')
    const unavailable = callUnavailable(accountId)
    if (unavailable) throw new Error(unavailable)
    const conversation = typeof target === 'string' ? await getDirectChat(target) : target
    if (conversation.kind !== 'direct') throw new Error('语音通话仅用于私聊。')
    if (!await call.startCall(conversation, accountId)) {
      const current = call.getSnapshot()
      if (current.phase === 'idle') throw new Error('实时连接未就绪。')
      if (current.phase !== 'ended') throw new Error('已有通话正在进行。')
    }
  }

  const rotateKeys = useCallback(async (addOwnDevices = false) => {
    if (!connection || connection.conversation.profile !== 'mls') return
    const signal = AbortSignal.timeout(60_000)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await synchronizeOnce(connection, signal)
      try {
        await mls.rotate(connection.conversation, signal, true, addOwnDevices)
        await synchronizeOnce(connection, signal)
        refreshDirectory.current()
        return
      } catch (error) {
        if (!(error instanceof LimError) || error.kind !== 'epoch_conflict' || attempt === 2) throw error
      }
    }
  }, [connection, mls])

  const inviteDevice = useCallback(async (conversation: Conversation, device: string, signal: AbortSignal) => {
    const link = { identity, client, mls, conversation, room: roomKey(identity, conversation.conversation_id) }
    await synchronizeOnce(link, signal)
    const changed = await mls.rotate(conversation, signal, true, device)
    await synchronizeOnce(link, signal)
    return changed
  }, [identity, client, mls])

  const verifyContact = useCallback(async (account: string, fingerprint: string) => {
    if (await mls.verify(account, fingerprint, new AbortController().signal)) {
      setCycle((count) => count + 1)
    }
  }, [mls])

  const cursor = timeline?.cursor

  const value: Chat = {
    client,
    identity,
    rooms: presentedRooms,
    roomsError,
    ready,
    active,
    items,
    projected,
    visibleMessages,
    previews,
    trust,
    mls,
    unread: reading?.counts ?? {},
    readSeq: readSeq ?? undefined, locatedSeq, markSeen,
    needsEnrollment: authorizationRequested && localIdentityCount === 0,
    sendIssue,
    createChat,
    rotateKeys, inviteDevice,
    verifyContact,
    prepended: cursor?.prepended ?? 0,
    position: cursor ? { floor: cursor.floor, before: cursor.before, after: cursor.after } : null,
    canLoadOlder: Boolean(active?.profile !== 'mls' && verified && cursor && cursor.before !== cursor.floor),
    olderBusy,
    status,
    realtime: socketOnline,
    issue: storageIssue || issue || status.detail || '',
    verified,
    timelineReady,
    timelineError: timeline === null && Boolean(room),
    nav,
    setNav,
    workspace,
    search,
    chatSearchOpen,
    chatSearch,
    infoOpen,
    replyTo,
    lightbox,
    enterToSend,
    ...contactsState,
    remarks,
    contactSelection,
    selectContact,
    call,
    startCall,
    callUnavailable,
    setSearch,
    setChatSearchOpen,
    setChatSearch,
    setInfoOpen,
    setWorkspace,
    setReplyTo,
    setLightbox,
    setEnterToSend,
    refresh: () => refreshDirectory.current(),
    startDirectChat,
    openRoom: openChat,
    closeRoom: () => navigate('/'),
    loadOlderMessages,
    send,
    sendRich,
    toggleReaction,
    votePoll,
    togglePin,
    recallMessage,
    retryMessage,
    logout: async () => {
      delivery.current.forEach((current) => current.abort())
      delivery.current.clear()
      clearMediaObjectUrls()
      await onLogout()
    },
    retry: () => {
      setSync({ room, value: LOADING })
      setMessage({ room: '', text: '' })
      setCycle((count) => count + 1)
    },
  }

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>
}
