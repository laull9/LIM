import {
  Ban, Bell, Bookmark, Check, ChevronRight, Loader2, LogOut, MessageSquarePlus, Monitor, RefreshCw,
  Search, Star, TriangleAlert, UserPlus, Users, X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { NavLink } from 'react-router'
import styles from './Sidebar.module.css'
import { Input } from './ui/input'
import { Button } from './ui/button'
import { Separator } from './ui/separator'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { WaveLine } from './WaveDecor'
import { useChat } from '../chat/chat-context'
import { accountLabel, avatarInitials, contactName, formatListTime, roomColor, roomTitle } from '../chat/naming'
import { explain } from '../chat/protocol'
import type { AccountPrefs, ContactEntry, Conversation } from '../chat/protocol'
import { roomKey } from '../chat/storage'
import { useAccountSearch } from '../chat/contacts'
import { useTheme } from '../theme'

type Filter = 'all' | 'direct' | 'group'

function readDraft(key: string) {
  try {
    return localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}

function RoomAvatar({ room, title, size = 44 }: { room: Conversation; title: string; size?: number }) {
  const bg = roomColor(room.conversation_id, room.kind)
  return (
    <span
      className={styles.tile}
      style={{ background: bg, width: size, height: size, borderRadius: room.kind === 'direct' ? 999 : 14 }}
      aria-hidden="true"
    >
      {room.kind === 'system' ? <Bell size={Math.round(size * 0.44)} />
        : room.kind === 'self' ? <Bookmark size={Math.round(size * 0.44)} />
          : room.kind === 'group' ? <Users size={Math.round(size * 0.44)} />
            : <span className="text-sm font-extrabold">{avatarInitials(title)}</span>}
    </span>
  )
}

function defaultPreview(room: Conversation) {
  if (room.kind === 'system') return '系统通知与安全提醒'
  if (room.kind === 'self') return '记录文字、语音、照片与文件'
  if (room.kind === 'group') return `${room.members?.length ?? 0} 位成员`
  return '开始这段对话…'
}

function ChatActions() {
  const { setWorkspace } = useChat()
  return <nav className="mt-3 flex flex-wrap gap-1" aria-label="发起联系">
    <Button size="sm" variant="secondary" onClick={() => setWorkspace('add-friend')}><UserPlus />加好友</Button>
    <Button size="sm" variant="secondary" onClick={() => setWorkspace('group')}><Users />创建群聊</Button>
    <Button size="sm" variant="ghost" onClick={() => setWorkspace('new')}><MessageSquarePlus />私聊</Button>
  </nav>
}

function ChatsView() {
  const {
    rooms, roomsError, ready, active, search, setSearch, refresh, status, identity, setWorkspace, needsEnrollment,
    previews, unread, openRoom, remarks,
  } = useChat()
  const [filter, setFilter] = useState<Filter>('all')
  const field = useRef<HTMLInputElement>(null)

  const ordered = useMemo(() => {
    const query = search.trim().toLowerCase()
    const filtered = rooms.filter((room) => {
      if (filter === 'direct' && room.kind !== 'direct') return false
      if (filter === 'group' && room.kind !== 'group') return false
      if (!query) return true
      const title = roomTitle(room, identity.account, remarks).toLowerCase()
      const preview = (previews[room.conversation_id]?.summary ?? '').toLowerCase()
      return title.includes(query) || preview.includes(query) || room.conversation_id.toLowerCase().includes(query)
    })
    const rank = (kind?: Conversation['kind']) => (kind === 'system' ? 0 : kind === 'self' ? 1 : 2)
    return filtered.sort((a, b) => {
      const diff = rank(a.kind) - rank(b.kind)
      if (diff !== 0) return diff
      const activity = (previews[b.conversation_id]?.updatedAt ?? 0) - (previews[a.conversation_id]?.updatedAt ?? 0)
      if (activity !== 0) return activity
      return roomTitle(a, identity.account, remarks).localeCompare(roomTitle(b, identity.account, remarks))
    })
  }, [rooms, filter, search, identity.account, previews, remarks])

  const pinnedCount = ordered.filter((room) => room.kind === 'system' || room.kind === 'self').length

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
      event.preventDefault()
      field.current?.focus()
      field.current?.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const subtitle = roomsError
    ? '暂时无法刷新'
    : !ready ? '正在加载会话…'
      : status.state === 'offline' ? '离线 · 重连中'
        : ''

  return (
    <div className={styles.panelView}>
      <header className={styles.header}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-xl font-extrabold tracking-tight">消息</h1>
            {subtitle && (
              <p className="mt-0.5 truncate text-xs font-medium text-muted-foreground" data-state={status.state}>
                {subtitle}
              </p>
            )}
          </div>
          <div className="flex items-center gap-1">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button size="icon-sm" variant="secondary" onClick={refresh} aria-label="刷新会话目录">
                  <RefreshCw />
                </Button>
              </TooltipTrigger>
              <TooltipContent>刷新</TooltipContent>
            </Tooltip>
            <Button size="sm" variant="ghost" onClick={() => setWorkspace('history')}><Search />查记录</Button>
          </div>
        </div>

        <ChatActions />
        {needsEnrollment && <Button variant="link" size="sm" className="mt-1 h-auto p-0 text-xs"
          onClick={() => setWorkspace('enroll')}>授权此设备同步消息</Button>}
        <div className="relative mt-3">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            ref={field}
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜索会话或最近消息…"
            aria-label="搜索会话名称或最近消息"
            aria-keyshortcuts="Meta+K Control+K"
            className="border-transparent bg-muted pl-9 pr-12 focus-visible:bg-card"
          />
          {search ? (
            <button
              type="button"
              className="absolute right-2 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => setSearch('')}
              aria-label="清除搜索"
            >
              <X size={14} />
            </button>
          ) : (
            <kbd aria-hidden="true" className="absolute right-2.5 top-1/2 hidden -translate-y-1/2 rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] font-bold text-muted-foreground md:block">
              {/Macintosh|iPad|iPhone/.test(navigator.userAgent) ? '⌘K' : 'Ctrl+K'}
            </kbd>
          )}
        </div>

        <div className="mt-3 grid grid-cols-3 gap-1 rounded-xl bg-muted p-1" role="tablist" aria-label="筛选会话">
          {([['all', '全部'], ['direct', '私聊'], ['group', '群组']] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              onClick={() => setFilter(key)}
              className={`rounded-lg py-1.5 text-xs font-bold transition-all duration-150 ${filter === key ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      <div className="relative min-h-0 flex-1">
        {roomsError ? (
          <p role="alert" className={styles.notice}>
            <TriangleAlert size={14} aria-hidden="true" /> {roomsError}
          </p>
        ) : null}
        {!ready ? (
          <p role="status" className={styles.notice}>
            <Loader2 size={14} className="animate-spin" aria-hidden="true" /> 正在加载会话…
          </p>
        ) : rooms.length === 0 ? (
          <div className={styles.empty}>
            <WaveLine className="mb-3 w-16 text-tide" />
            <p className="text-sm font-semibold">暂无会话</p>
            <p className="mt-1 text-xs leading-relaxed">可以发起私聊，也可以邀请朋友创建群聊。</p>
          </div>
        ) : ordered.length === 0 ? (
          <p className={styles.notice}>没有匹配的会话。</p>
        ) : (
          <nav className={styles.list} aria-label="可访问的会话">
            {ordered.map((room, index) => {
              const selected = active?.conversation_id === room.conversation_id
              const draft = readDraft(`lim.draft.${roomKey(identity, room.conversation_id)}`).trim()
              const previewInfo = previews[room.conversation_id]
              const preview = previewInfo?.summary || defaultPreview(room)
              const timeLabel = formatListTime(previewInfo?.updatedAt)
              const count = unread[room.conversation_id] ?? 0
              return (
                <div key={room.conversation_id}>
                  {index === 0 && pinnedCount > 0 && <div className={styles.sectionLabel}>置顶</div>}
                  {index === pinnedCount && pinnedCount > 0 && <div className={styles.sectionLabel}>会话</div>}
                  <NavLink
                    to={`/c/${room.conversation_id}`}
                    className={styles.item}
                    data-active={selected}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
                      event.preventDefault()
                      openRoom(room.conversation_id)
                    }}
                  >
                    <RoomAvatar room={room} title={roomTitle(room, identity.account, remarks)} />
                    <div className="min-w-0">
                      <div className={styles.name}>
                        <span className="truncate">{roomTitle(room, identity.account, remarks)}</span>
                        {room.kind === 'system' && (
                          <span className="shrink-0 rounded-full bg-coral/15 px-1.5 py-0.5 text-[10px] font-extrabold text-coral">
                            官方
                          </span>
                        )}
                      </div>
                      <div className={styles.preview} data-unread={count > 0} title={draft || preview}>
                        {draft ? (
                          <>
                            <span className="font-bold text-coral">[草稿] </span>
                            {draft}
                          </>
                        ) : preview}
                      </div>
                    </div>
                    <div className={styles.meta}>
                      {timeLabel && <span className={styles.time} data-unread={count > 0}>{timeLabel}</span>}
                      {count > 0 && (
                        <span className={styles.unreadBadge} aria-label={`${count} 条未读消息`}>{count > 99 ? '99+' : count}</span>
                      )}
                    </div>
                  </NavLink>
                </div>
              )
            })}
          </nav>
        )}
      </div>
    </div>
  )
}

const CONTACT_SHORTCUTS = [
  { kind: 'requests', label: '好友申请', Icon: UserPlus },
  { kind: 'groups', label: '我的群聊', Icon: Users },
  { kind: 'blocks', label: '黑名单', Icon: Ban },
] as const

function ContactsView() {
  const {
    client, identity, contacts, contactsError, contactsReady, contactSelection, selectContact,
    incomingRequests, outgoingRequests, blockedAccounts, refreshContacts,
  } = useChat()
  const [query, setQuery] = useState('')
  const { normalized, result, retrySearch } = useAccountSearch(client, identity.generation, query)
  const needle = normalized.toLocaleLowerCase()

  const groups = useMemo(() => {
    const grouped = new Map<string, ContactEntry[]>()
    const matches = contacts.filter((account) =>
      [account.remark, account.display_name, account.username].some((value) => value?.toLocaleLowerCase().includes(needle)))
    for (const account of matches.sort((a, b) => contactName(a).localeCompare(contactName(b), 'zh-CN'))) {
      const initial = contactName(account).replace(/^@/, '').match(/^\p{L}/u)?.[0]?.toUpperCase() ?? '#'
      const label = account.starred ? '星标联系人' : account.group_tag?.trim() || initial
      const key = account.starred ? '0' : `1:${label}`
      const rows = grouped.get(key) ?? []
      rows.push(account)
      grouped.set(key, rows)
    }
    return [...grouped].sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
  }, [contacts, needle])

  const remote = result?.users.filter((user) => user.account !== identity.account
    && !contacts.some((entry) => entry.account === user.account)
    && !blockedAccounts.some((entry) => entry.account === user.account)) ?? []
  const incomingCount = incomingRequests.filter((entry) => entry.status === 'pending').length

  function accountRow(user: ContactEntry, kind: 'contact' | 'request') {
    const name = contactName(user)
    const selected = contactSelection?.kind === kind && contactSelection.account.account === user.account
    const sent = kind === 'request' && outgoingRequests.some((entry) =>
      entry.to_account === user.account && entry.status === 'pending')
    return (
      <button key={user.account} type="button" className={styles.item} data-active={selected}
        aria-current={selected ? 'true' : undefined} onClick={() => selectContact({ kind, account: user })}>
        <span className={`${styles.tile} size-10 rounded-full`} style={{ background: roomColor(user.account) }} aria-hidden="true">
          {avatarInitials(name)}
        </span>
        <span className="min-w-0">
          <span className={`${styles.name} block truncate`}>{name}</span>
          <span className={`${styles.preview} block truncate`}>@{user.username}</span>
        </span>
        {user.starred ? <Star size={14} className="fill-amber text-amber" aria-label="已加星标" />
          : sent ? <span className="text-[11px] font-semibold text-muted-foreground">已申请</span>
            : <ChevronRight size={15} className="text-muted-foreground" aria-hidden="true" />}
      </button>
    )
  }

  return (
    <div className={styles.panelView}>
      <header className={styles.header}>
        <div className="flex items-center justify-between gap-2">
          <div>
            <h1 className="text-xl font-extrabold tracking-tight">联系人</h1>
            <p className="mt-0.5 text-xs font-medium text-muted-foreground">
              {contactsReady ? `${contacts.length} 位联系人` : '正在加载…'}
            </p>
          </div>
        </div>
        <ChatActions />
        <div className="relative mt-3">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索联系人或查找用户" aria-label="搜索备注、昵称或用户名"
            className="border-transparent bg-muted pl-9 focus-visible:bg-card" />
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto pb-4">
        <nav aria-label="通讯录快捷入口">
          {CONTACT_SHORTCUTS.map(({ kind, label, Icon }) => {
            const selected = contactSelection?.kind === kind
            return (
              <button key={kind} type="button" className={styles.item} data-active={selected}
                aria-current={selected ? 'page' : undefined} onClick={() => selectContact({ kind })}>
                <span className="grid size-10 place-items-center rounded-xl bg-accent text-accent-foreground"><Icon size={18} /></span>
                <span className="text-sm font-bold">{label}</span>
                {kind === 'requests' && incomingCount > 0
                  ? <span className="rounded-full bg-coral px-2 py-0.5 text-xs font-bold text-white"
                    aria-label={`${incomingCount} 条待处理好友申请`}>{incomingCount}</span>
                  : <ChevronRight size={15} className="text-muted-foreground" aria-hidden="true" />}
              </button>
            )
          })}
        </nav>
        {contactsError && <div className="mx-4 my-2 rounded-xl bg-muted p-3">
          <p role="alert" className="text-xs text-destructive">{contactsError}</p>
          <Button variant="link" size="sm" onClick={() => void refreshContacts()}>重试</Button>
        </div>}
        <nav className="mt-3" aria-label="我的联系人">
          {groups.map(([key, accounts]) => (
            <section key={key} className="mb-2">
              <h2 className={`${styles.sectionLabel} mx-3`}>{key === '0' ? '星标联系人' : key.slice(2)}</h2>
              {accounts.map((user) => accountRow(user, 'contact'))}
            </section>
          ))}
          {contactsReady && groups.length === 0 && <p className="px-5 py-4 text-xs text-muted-foreground">
            {needle ? '没有匹配的联系人。' : '搜索用户名，向对方发送好友申请。'}
          </p>}
        </nav>
        {normalized && <section className="mt-2">
          <h2 className={`${styles.sectionLabel} mx-3`}>查找新朋友</h2>
          {!result ? <p role="status" className="px-5 py-2 text-xs text-muted-foreground">正在搜索…</p>
            : result.issue ? <div role="alert" className="px-5 py-2 text-xs text-destructive">{result.issue}
              <Button variant="link" size="sm" onClick={retrySearch}>重试搜索</Button></div>
              : remote.length ? remote.map((user) => accountRow(user, 'request'))
                : <p className="px-5 py-2 text-xs text-muted-foreground">没有更多匹配用户。</p>}
        </section>}
      </div>
    </div>
  )
}

function PrivacySettings() {
  const { accountPrefs, setAccountPrefs, contactsError, refreshContacts } = useChat()
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')

  async function change(patch: Partial<AccountPrefs>) {
    setBusy(true)
    setIssue('')
    try {
      await setAccountPrefs(patch)
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <fieldset className="my-4 space-y-3" disabled={busy}>
      <legend className="text-[11px] font-extrabold tracking-wider text-muted-foreground">隐私</legend>
      {accountPrefs === null ? <p className="text-xs text-muted-foreground">当前服务版本尚未提供隐私偏好。</p>
        : !accountPrefs ? contactsError ? <div>
          <p role="alert" className="text-xs text-destructive">{contactsError}</p>
          <Button variant="link" size="sm" onClick={() => void refreshContacts()}>重新读取隐私偏好</Button>
        </div> : <p role="status" className="text-xs text-muted-foreground">正在读取隐私偏好…</p> : <>
          <label className="flex items-center justify-between gap-2 text-sm font-bold">
            谁可以发起私聊
            <select className="rounded-lg border border-border bg-card px-2 py-1.5 text-xs"
              value={accountPrefs.direct_policy}
              onChange={(event) => void change({ direct_policy: event.target.value as AccountPrefs['direct_policy'] })}>
              <option value="everyone">任何人</option><option value="contacts_only">仅联系人</option>
            </select>
          </label>
          <label className="flex items-center justify-between gap-2 text-sm font-bold">
            谁可以发起通话
            <select className="rounded-lg border border-border bg-card px-2 py-1.5 text-xs"
              value={accountPrefs.call_policy}
              onChange={(event) => void change({ call_policy: event.target.value as AccountPrefs['call_policy'] })}>
              <option value="everyone">任何人</option><option value="contacts_only">仅联系人</option>
              <option value="nobody">拒绝所有人</option>
            </select>
          </label>
          {busy && <p role="status" className="text-xs text-muted-foreground">正在保存…</p>}
          {issue && <p role="alert" className="text-xs text-destructive">{issue}</p>}
        </>}
    </fieldset>
  )
}

function SettingsView() {
  const { identity, enterToSend, setEnterToSend, setWorkspace, refresh, logout } = useChat()
  const { theme, toggle } = useTheme()

  return (
    <div className={styles.panelView}>
      <header className={styles.header}>
        <h1 className="text-xl font-extrabold tracking-tight">设置</h1>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-6">
        <div className="flex items-center gap-3 rounded-2xl bg-muted p-3">
          <span
            className="grid size-11 shrink-0 place-items-center rounded-full text-sm font-extrabold text-white"
            style={{ background: roomColor(identity.account) }}
          >
            {avatarInitials(identity.display_name || identity.username || identity.device)}
          </span>
          <div className="min-w-0">
            <div className="truncate text-sm font-extrabold">{accountLabel(identity)}</div>
            {identity.username && (
              <div className="truncate text-xs text-muted-foreground">@{identity.username}</div>
            )}
          </div>
        </div>

        <div className="mt-5 text-[11px] font-extrabold tracking-wider text-muted-foreground">外观</div>
        <div className="flex items-center justify-between gap-3 py-3">
          <div>
            <div className="text-sm font-bold">界面主题</div>
            <div className="text-xs text-muted-foreground">选择浅色或深色界面</div>
          </div>
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1">
            <button type="button" onClick={() => { if (theme !== 'light') toggle() }}
              className={`rounded-lg px-2.5 py-1 text-xs font-bold transition-all duration-150 ${theme === 'light' ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground'}`}>
              浅色
            </button>
            <button type="button" onClick={() => { if (theme !== 'dark') toggle() }}
              className={`rounded-lg px-2.5 py-1 text-xs font-bold transition-all duration-150 ${theme === 'dark' ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground'}`}>
              深色
            </button>
          </div>
        </div>
        <Separator />

        <div className="mt-4 text-[11px] font-extrabold tracking-wider text-muted-foreground">输入</div>
        <div className="flex items-center justify-between gap-3 py-3">
          <div>
            <div className="text-sm font-bold">Enter 发送消息</div>
            <div className="text-xs text-muted-foreground">关闭后使用 Ctrl/⌘ + Enter 发送</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={enterToSend}
            onClick={() => setEnterToSend(!enterToSend)}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200 ${enterToSend ? 'bg-tide' : 'bg-muted-foreground/30'}`}
          >
            <span className={`inline-flex size-5 items-center justify-center rounded-full bg-white text-tide shadow-xs transition-transform duration-200 ease-out ${enterToSend ? 'translate-x-5' : 'translate-x-0.5'}`}>
              {enterToSend && <Check size={11} strokeWidth={3} />}
            </span>
          </button>
        </div>
        <Separator />

        <PrivacySettings />
        <Separator />
        <div className="mt-4 space-y-2">
          <Button variant="secondary" className="w-full justify-start" onClick={() => setWorkspace('devices')}>
            <Monitor /> 账号与设备
          </Button>
          <Button variant="secondary" className="w-full justify-start" onClick={refresh}>
            <RefreshCw /> 刷新消息与联系人
          </Button>
          <Button variant="ghost" className="w-full justify-start text-coral hover:bg-coral/10 hover:text-coral"
            onClick={() => void logout()}>
            <LogOut /> 退出登录
          </Button>
        </div>
      </div>
    </div>
  )
}

/** 左侧主面板：根据导轨切换会话目录、联系人与设置。 */
export function Sidebar() {
  const { nav, identity, status, setWorkspace } = useChat()

  return (
    <section className={styles.sidebar} aria-label="主导航面板">
      {nav === 'chats' && <ChatsView />}
      {nav === 'contacts' && <ContactsView />}
      {nav === 'settings' && <SettingsView />}

      <button type="button" className={styles.device} onClick={() => setWorkspace('devices')}>
        <span className={styles.deviceAvatar} aria-hidden="true">
          {avatarInitials(identity.display_name || identity.username || identity.device)}
        </span>
        <div className="min-w-0 flex-1 text-left">
          <strong className="block truncate text-[13px] font-bold">{accountLabel(identity)}</strong>
          {identity.username && <small className={styles.deviceHandle}>@{identity.username}</small>}
        </div>
        <span className={styles.deviceBadge} data-state={status.state}>
          <i aria-hidden="true" />
          {status.state === 'online' ? '在线' : status.state === 'blocked' ? '暂停' : '离线'}
        </span>
      </button>
    </section>
  )
}
