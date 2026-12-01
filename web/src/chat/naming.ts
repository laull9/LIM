import type { Account, ContactEntry, Conversation, Identity } from './protocol'
import type { SavedMessage } from './storage'

export function roomName(id: string) {
  return `会话 ${id.slice(-6).toUpperCase()}`
}

export function roomTitle(room: Conversation, ownAccount: string, remarks?: ReadonlyMap<string, string>) {
  if (room.kind === 'system') return room.title || '系统消息'
  if (room.kind === 'self') return '我的笔记'
  if (room.kind === 'direct') {
    const other = room.members?.find((member) => member.account !== ownAccount)
    if (other) return contactName(other, remarks)
  }
  if (room.title) return room.title
  return roomName(room.conversation_id)
}

export const TRUST_LABEL = {
  tofu: '未核验',
  verified: '已核验',
  changed: '安全码已变更',
} as const

export function roomSubtitle(room: Conversation, ownAccount: string) {
  if (room.kind === 'system') return '系统通知'
  if (room.kind === 'self') return '随时记录想法与文件'
  if (room.kind === 'direct') {
    const other = room.members?.find((member) => member.account !== ownAccount)
    if (other) return `@${other.username}`
  }
  if (room.kind === 'group') {
    const count = room.members?.length ?? 0
    return count > 0 ? `${count} 位成员` : '群聊'
  }
  return '会话'
}

export function formatListTime(ts?: number) {
  if (!ts) return ''
  const date = new Date(ts)
  const now = new Date()
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  if (sameDay) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (
    date.getFullYear() === yesterday.getFullYear()
    && date.getMonth() === yesterday.getMonth()
    && date.getDate() === yesterday.getDate()
  ) {
    return '昨天'
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}/${date.getDate()}`
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

export function avatarInitials(name: string) {
  const clean = name.trim()
  if (!clean) return 'L'
  if (/^[A-Za-z0-9_ ]+$/.test(clean)) {
    const words = clean.split(/\s+/).filter(Boolean)
    if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase()
    return clean.slice(0, 2).toUpperCase()
  }
  return clean.slice(-1)
}

export function accountLabel(identity: Identity) {
  return identity.display_name || (identity.username ? `@${identity.username}` : `账号 ${identity.account.slice(-6)}`)
}

export function contactName(account: Account & Pick<ContactEntry, 'remark'>, remarks?: ReadonlyMap<string, string>) {
  return remarks?.get(account.account)?.trim() || account.remark?.trim()
    || account.display_name.trim() || `@${account.username}`
}

export function directPeer(room: Conversation, ownAccount: string) {
  return room.kind === 'direct' ? room.members?.find((member) => member.account !== ownAccount) : undefined
}

export function senderLabel(item: SavedMessage, remarks?: ReadonlyMap<string, string>) {
  const remark = item.account ? remarks?.get(item.account)?.trim() : undefined
  return remark || item.display_name?.trim() || (item.username ? `@${item.username}` : deviceLabel(item.device))
}

const TILE_COLORS = ['#0f8b8d', '#2f9e6e', '#3d9cc9', '#c25e9e', '#e9a23b', '#5b6cf0']

export function roomColor(id: string, kind?: Conversation['kind']) {
  if (kind === 'system') return '#f26b4e'
  if (kind === 'self') return '#0f8b8d'
  let hash = 0
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) % 9973
  return TILE_COLORS[hash % TILE_COLORS.length]
}

export function deviceLabel(id: string) {
  return `设备 ${id.slice(-2).toUpperCase()}`
}
