import { createContext, useContext } from 'react'
import type { Account, AccountPrefs, ContactEntry, ContactPatch, ContactRequest, Conversation, Identity, LimClient } from './protocol'
import type { PendingMessage, RoomPreviews, SavedMessage, TrustedContact } from './storage'
import type { MediaEncryption } from './encrypted-media'
import type { MlsClient } from './mls'
import type { CallController } from './call'
import type { SyncStatus } from './sync'
import type { ProjectedMessage, ProjectedTimeline, RichPayload } from './rich-message'

export type Item = SavedMessage | PendingMessage
export type Workspace = 'none' | 'new' | 'group' | 'add-friend' | 'history' | 'devices' | 'enroll'
export type NavKey = 'chats' | 'contacts' | 'settings'
export type ContactSelection =
  | { kind: 'requests' | 'groups' | 'blocks' }
  | { kind: 'contact' | 'request'; account: Account }

export interface LightboxMedia {
  roomId: string
  mediaId: string
  kind: 'image' | 'video'
  name: string
  mime: string
  encryption?: MediaEncryption
}

export interface Chat {
  client: LimClient
  identity: Identity
  rooms: Conversation[]
  roomsError: string
  ready: boolean
  active: Conversation | null
  items: Item[]
  projected: ProjectedTimeline
  visibleMessages: ProjectedMessage[]
  previews: RoomPreviews
  trust: TrustedContact[]
  mls: MlsClient
  unread: Record<string, number>
  needsEnrollment: boolean
  readSeq: string | undefined
  locatedSeq: string | null
  markSeen: (seq: string) => void
  sendIssue: string
  createChat: (accounts: string[], title?: string, profile?: Conversation['profile']) => Promise<void>
  rotateKeys: (addOwnDevices?: boolean) => Promise<void>
  inviteDevice: (room: Conversation, device: string, signal: AbortSignal) => Promise<boolean>
  verifyContact: (account: string, fingerprint: string) => Promise<void>
  prepended: number
  position: { floor: string; before: string; after: string } | null
  canLoadOlder: boolean
  olderBusy: boolean
  status: SyncStatus
  realtime: boolean
  issue: string
  verified: boolean
  timelineReady: boolean
  timelineError: boolean
  nav: NavKey
  setNav: (value: NavKey) => void
  workspace: Workspace
  search: string
  chatSearchOpen: boolean
  chatSearch: string
  infoOpen: boolean
  replyTo: ProjectedMessage | null
  lightbox: LightboxMedia | null
  enterToSend: boolean
  contacts: ContactEntry[]
  incomingRequests: ContactRequest[]
  outgoingRequests: ContactRequest[]
  blockedAccounts: Account[]
  accountPrefs: AccountPrefs | null | undefined
  contactsReady: boolean
  requestsAvailable: boolean | undefined
  blocksAvailable: boolean | undefined
  remarks: ReadonlyMap<string, string>
  contactSelection: ContactSelection | null
  selectContact: (selection: ContactSelection | null) => void
  call: CallController
  callUnavailable: (accountId?: string) => string
  startCall: (target: Conversation | string) => Promise<void>
  contactsError: string
  setSearch: (value: string) => void
  setChatSearchOpen: (value: boolean) => void
  setChatSearch: (value: string) => void
  setInfoOpen: (value: boolean) => void
  setWorkspace: (value: Workspace) => void
  setReplyTo: (value: ProjectedMessage | null) => void
  setLightbox: (value: LightboxMedia | null) => void
  setEnterToSend: (value: boolean) => void
  refresh: () => void
  refreshContacts: () => Promise<void>
  updateContact: (accountId: string, patch: ContactPatch) => Promise<void>
  sendContactRequest: (accountId: string, note?: string) => Promise<void>
  respondContactRequest: (requestId: string, action: 'accept' | 'reject') => Promise<void>
  blockContact: (account: Account) => Promise<void>
  unblockContact: (accountId: string) => Promise<void>
  setAccountPrefs: (patch: Partial<AccountPrefs>) => Promise<void>
  removeContact: (accountId: string) => Promise<void>
  startDirectChat: (accountId: string) => Promise<void>
  openRoom: (id: string, seq?: string) => void
  closeRoom: () => void
  loadOlderMessages: () => void
  send: (text: string) => Promise<void>
  sendRich: (payload: RichPayload) => Promise<void>
  toggleReaction: (targetSeq: string, emoji: string) => Promise<void>
  votePoll: (targetSeq: string, option: number) => Promise<void>
  togglePin: (targetSeq: string, pinned: boolean) => Promise<void>
  recallMessage: (targetSeq: string) => Promise<void>
  retryMessage: (id: string) => Promise<void>
  logout: () => Promise<void>
  retry: () => void
}

export const ChatContext = createContext<Chat | null>(null)

export function useChat() {
  const value = useContext(ChatContext)
  if (!value) throw new Error('useChat 必须在 ChatProvider 内使用')
  return value
}

export type { Account, Conversation }
