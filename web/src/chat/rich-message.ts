import { z } from 'zod'
import { senderLabel } from './naming'
import { uuid, sequence } from './protocol'
import type { PendingMessage, SavedMessage } from './storage'
import type { SendContentType } from './protocol'

const encryption = z.object({
  alg: z.literal('AES-256-GCM'), key_base64: z.string(), iv_base64: z.string(), sha256_hex: z.string(),
})
const mediaFields = { mediaId: uuid, mime: z.string(), encryption: encryption.optional() }
const mediaPreview = z.object({
  ...mediaFields, size: z.number().int().positive().max(64 * 1024),
  width: z.number().int().positive().max(512), height: z.number().int().positive().max(512),
})
const media = z.object({
  ...mediaFields, name: z.string(), size: z.number().nonnegative(),
  width: z.number().optional(), height: z.number().optional(), duration: z.number().optional(),
  preview: mediaPreview.optional().catch(undefined),
  videoEncryption: z.object({
    alg: z.literal('AES-256-GCM-CHUNKED-v1'), key_base64: z.base64(), nonce_base64: z.base64(),
  }).optional(),
})
const voice = z.object({
  ...mediaFields, duration: z.number().nonnegative(), waveform: z.array(z.number()),
  codec: z.string().optional(), name: z.string().optional(), size: z.number().nonnegative().optional(),
})
const reply = z.object({ seq: sequence, sender: z.string(), preview: z.string() })
export type MediaRef = z.infer<typeof media>
export type MediaPreview = z.infer<typeof mediaPreview>
export type VoiceRef = z.infer<typeof voice>
export type ReplyRef = z.infer<typeof reply>

const callRecord = z.object({
  callId: z.string().min(1),
  media: z.literal('audio'),
  outcome: z.enum(['completed', 'missed', 'declined', 'canceled', 'failed']),
  duration: z.number().int().nonnegative(),
})
export type CallRecord = z.infer<typeof callRecord>
export const CALL_OUTCOME_LABEL: Record<CallRecord['outcome'], string> = {
  completed: '已通话', missed: '未接听', declined: '已拒接', canceled: '已取消', failed: '未能接通',
}

const envelope = { v: z.literal(1), lim_msg: z.literal(true), ts: z.number().optional() }
const message = { ...envelope, replyTo: reply.optional() }
const caption = z.string().optional()
const richMessage = z.discriminatedUnion('kind', [
  z.object({ ...message, kind: z.literal('text'), text: z.string() }),
  z.object({ ...message, kind: z.literal('image'), images: z.array(media).min(1), text: caption }),
  z.object({ ...message, kind: z.literal('video'), video: media, text: caption }),
  z.object({ ...message, kind: z.literal('voice'), voice }),
  z.object({ ...message, kind: z.literal('file'), file: media.extend({ ext: z.string() }), text: caption }),
  z.object({ ...message, kind: z.literal('code'), code: z.object({ lang: z.string(), content: z.string() }), text: caption }),
  z.object({ ...message, kind: z.literal('location'), location: z.object({
    name: z.string(), address: z.string(), lat: z.number().optional(), lng: z.number().optional(),
  }) }),
  z.object({ ...message, kind: z.literal('poll'), poll: z.object({ question: z.string(), options: z.array(z.string()).min(2) }) }),
  z.object({ ...envelope, kind: z.literal('system'), title: caption, text: z.string() }),
  z.object({ ...envelope, kind: z.literal('call_record'), call: callRecord }),
  z.object({ ...envelope, kind: z.literal('reaction'), targetSeq: sequence, emoji: z.string(), op: z.enum(['add', 'remove']) }),
  z.object({ ...envelope, kind: z.literal('poll_vote'), targetSeq: sequence, option: z.number().int().nonnegative() }),
  z.object({ ...envelope, kind: z.literal('pin'), targetSeq: sequence, pinned: z.boolean() }),
  z.object({ ...envelope, kind: z.literal('recall'), targetSeq: sequence }),
])
export type RichPayload = z.infer<typeof richMessage>

export type DisplayKind =
  | 'text'
  | 'raw_json'
  | 'image'
  | 'video'
  | 'voice'
  | 'call_record'
  | 'file'
  | 'code'
  | 'location'
  | 'poll'
  | 'system'

export interface ReactionSummary {
  emoji: string
  accounts: string[]
  names: string[]
}

export interface ProjectedMessage {
  raw: SavedMessage | PendingMessage
  pending: boolean
  seq?: string
  id: string
  senderId: string
  senderName: string
  own: boolean
  ts: number
  kind: DisplayKind
  rich?: RichPayload
  text: string
  replyTo?: ReplyRef
  reactions: ReactionSummary[]
  pollVotes: Map<number, string[]>
  pinned: boolean
  recalled: boolean
}

export interface ProjectedMediaItem {
  seq: string
  kind: 'image' | 'video'
  media: MediaRef
  senderName: string
  ts: number
}

export interface ProjectedFileItem {
  seq: string
  file: MediaRef & { ext: string }
  senderName: string
  ts: number
}

export interface ProjectedTimeline {
  messages: ProjectedMessage[]
  bySeq: Map<string, ProjectedMessage>
  media: ProjectedMediaItem[]
  files: ProjectedFileItem[]
  pinned: ProjectedMessage[]
}

export const QUICK_REACTIONS = ['👍', '🌊', '❤️', '😂', '🔥', '👀', '🙌', '✅']

export const EMOJI_SET: Record<string, string[]> = {
  常用: ['👍', '🌊', '❤️', '😂', '🔥', '👀', '🙌', '✅', '🎉', '🙏', '😮', '😢'],
  表情: ['😀', '😄', '😁', '😆', '🥹', '😊', '😇', '🙂', '😉', '😌', '😍', '🥰', '😘', '😋', '😛', '🤔', '🤨', '😐', '😑', '😶', '🙄', '😏', '😴', '🤯', '😎', '🥳', '😤', '😭', '🥶', '🤝'],
  自然: ['🌊', '🐚', '🐳', '🐬', '🦀', '🐠', '🪸', '🏝️', '⛵', '🌅', '🌙', '⭐', '☀️', '🌧️', '🌈', '🍃', '🌴', '🪼'],
  物品: ['💻', '📱', '⌚', '🎧', '📷', '🎬', '🎙️', '📎', '📌', '✏️', '📐', '🧭', '🗺️', '⚓', '💡'],
  符号: ['✨', '💯', '❗', '❓', '➕', '➖', '✖️', '➡️', '⬅️', '🔁', '🔔', '🔕', '♻️', '⚠️', '🆗'],
}

export type ControlPayload = Extract<RichPayload, { kind: 'reaction' | 'poll_vote' | 'pin' | 'recall' }>

export function isControlKind(kind: RichPayload['kind']) {
  return kind === 'reaction' || kind === 'poll_vote' || kind === 'pin' || kind === 'recall'
}

export function isControlPayload(payload: RichPayload): payload is ControlPayload {
  return isControlKind(payload.kind)
}

export function parseRichMessage(contentType: SendContentType | 'application/octet-stream' | undefined, rawText: string): RichPayload | null {
  if (contentType !== 'application/json') return null
  try {
    const parsed: unknown = JSON.parse(rawText)
    const result = richMessage.safeParse(parsed)
    return result.success ? result.data : null
  } catch {
    return null
  }
}

export function hasEncryptedAttachments(payload: RichPayload): boolean {
  const protectedPreview = (media: MediaRef) => !media.preview || media.preview.encryption?.alg === 'AES-256-GCM'
  switch (payload.kind) {
    case 'image': return payload.images.length > 0 && payload.images.every((image) =>
      image.encryption?.alg === 'AES-256-GCM' && protectedPreview(image))
    case 'video': return (payload.video.encryption?.alg === 'AES-256-GCM'
      || payload.video.videoEncryption?.alg === 'AES-256-GCM-CHUNKED-v1') && protectedPreview(payload.video)
    case 'voice': return payload.voice.encryption?.alg === 'AES-256-GCM'
    case 'file': return payload.file.encryption?.alg === 'AES-256-GCM'
    default: return true
  }
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatDuration(seconds: number) {
  const clean = Math.max(0, Math.floor(seconds))
  return `${Math.floor(clean / 60)}:${String(clean % 60).padStart(2, '0')}`
}

export function formatClock(ts: number) {
  const date = new Date(ts)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function formatDayDivider(ts: number) {
  const date = new Date(ts)
  const now = new Date()
  if (date.toDateString() === now.toDateString()) return '今天'
  const yesterday = new Date(now.getTime() - 86_400_000)
  if (date.toDateString() === yesterday.toDateString()) return '昨天'
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 · ${weekdays[date.getDay()]}`
}

export function sameCalendarDay(a: number, b: number) {
  return new Date(a).toDateString() === new Date(b).toDateString()
}

export function fileExtension(filename: string, mime = '') {
  const dot = filename.lastIndexOf('.')
  if (dot > 0 && dot < filename.length - 1) {
    return filename.slice(dot + 1).toLowerCase().slice(0, 8)
  }
  const slash = mime.indexOf('/')
  if (slash >= 0) return mime.slice(slash + 1).split(';')[0].toLowerCase().slice(0, 8)
  return 'file'
}

export function summarizeContent(
  contentType: SendContentType | 'application/octet-stream' | undefined,
  rawText: string, rich = parseRichMessage(contentType, rawText),
): string | null {
  if (!rich) return rawText.trim().slice(0, 80)
  return richSummary(rich)
}

function richSummary(rich: RichPayload) {
  if (isControlPayload(rich)) return null
  switch (rich.kind) {
    case 'image':
      return rich.text ? `📷 ${rich.text}` : rich.images.length > 1 ? `📷 ${rich.images.length} 张照片` : '📷 照片'
    case 'video':
      return rich.text ? `🎬 ${rich.text}` : `🎬 ${rich.video.name || '视频'}`
    case 'call_record': return '[语音通话]'
    case 'voice':
      return `🎙 语音 ${formatDuration(rich.voice.duration)}`
    case 'file':
      return `📎 ${rich.file.name}`
    case 'code':
      return `⌘ ${rich.code.lang || '代码'} 片段`
    case 'location':
      return `📍 ${rich.location.name}`
    case 'poll':
      return `📊 投票：${rich.poll.question}`
    case 'system':
      return rich.title ? `${rich.title} · ${rich.text}` : rich.text
    case 'text':
      return rich.text
  }
}

export function summarizeProjected(msg: ProjectedMessage): string {
  if (msg.recalled) return '此消息已撤回'
  if (msg.rich) {
    return richSummary(msg.rich) ?? msg.text
  }
  return msg.text
}

export function sameAuthor(a: Pick<SavedMessage, 'account' | 'device'>, b: Pick<SavedMessage, 'account' | 'device'>) {
  return a.account && b.account ? a.account === b.account : a.device === b.device
}

export function searchableText(text: string, rich?: RichPayload | null) {
  if (!rich) return text
  const fields = ['text' in rich ? rich.text ?? '' : '']
  switch (rich.kind) {
    case 'file': fields.push(rich.file.name); break
    case 'image': fields.push(...rich.images.map((image) => image.name)); break
    case 'video': fields.push(rich.video.name); break
    case 'code': fields.push(rich.code.lang, rich.code.content); break
    case 'location': fields.push(rich.location.name, rich.location.address); break
    case 'poll': fields.push(rich.poll.question, ...rich.poll.options); break
    case 'system': fields.push(rich.title ?? ''); break
    case 'call_record': fields.push('语音通话', CALL_OUTCOME_LABEL[rich.call.outcome]); break
  }
  return fields.filter(Boolean).join('\n')
}

export function searchMessages(messages: ProjectedMessage[], query: string) {
  const needle = query.trim().toLowerCase()
  if (!needle) return messages
  return messages.filter(({ recalled, text, rich }) => !recalled && searchableText(text, rich).toLowerCase().includes(needle))
}

export function projectTimeline(
  items: (SavedMessage | PendingMessage)[],
  ownAccount: string,
  ownDevice: string,
  ownName: string,
  remarks?: ReadonlyMap<string, string>,
): ProjectedTimeline {
  const messages: ProjectedMessage[] = []
  const bySeq = new Map<string, ProjectedMessage>()
  const reactionState = new Map<string, Map<string, Map<string, string>>>()
  const voteState = new Map<string, Map<string, number>>()

  for (const item of items) {
    const pending = 'status' in item
    const contentType = pending ? (item.contentType ?? 'text/plain') : item.type
    const rich = parseRichMessage(contentType, item.text)
    const senderId = pending ? ownAccount : (item.account ?? item.device)
    const senderName = pending ? ownName : senderLabel(item, remarks)

    if (rich && isControlPayload(rich)) {
      const target = bySeq.get(rich.targetSeq)
      if (!target) continue
      if (rich.kind === 'reaction') {
        let emojiMap = reactionState.get(rich.targetSeq)
        if (!emojiMap) {
          emojiMap = new Map()
          reactionState.set(rich.targetSeq, emojiMap)
        }
        let users = emojiMap.get(rich.emoji)
        if (!users) {
          users = new Map()
          emojiMap.set(rich.emoji, users)
        }
        if (rich.op === 'add') users.set(senderId, senderName)
        else users.delete(senderId)
      } else if (rich.kind === 'poll_vote') {
        let votes = voteState.get(rich.targetSeq)
        if (!votes) {
          votes = new Map()
          voteState.set(rich.targetSeq, votes)
        }
        votes.set(senderId, rich.option)
      } else if (rich.kind === 'pin') {
        target.pinned = rich.pinned
      } else if (rich.kind === 'recall') {
        const original = target.raw
        if (!pending && !('status' in original) && sameAuthor(item, original)) {
          target.recalled = true
          target.pinned = false
        }
      }
      continue
    }

    const own = pending || (item.account ? item.account === ownAccount : item.device === ownDevice)
    const ts = rich?.ts ?? (pending ? item.queuedAt : (item.receivedAt ?? Date.now()))
    let kind: DisplayKind = 'text'
    let text = item.text
    let replyTo: ReplyRef | undefined
    if (rich) {
      kind = rich.kind as DisplayKind
      if ('text' in rich && typeof rich.text === 'string') text = rich.text
      else text = ''
      if ('replyTo' in rich && rich.replyTo) replyTo = rich.replyTo
    } else if (contentType === 'application/json') {
      kind = 'raw_json'
    }

    const projected: ProjectedMessage = {
      raw: item,
      pending,
      seq: pending ? undefined : item.seq,
      id: item.id,
      senderId,
      senderName,
      own: kind === 'system' ? false : own,
      ts,
      kind,
      rich: rich ?? undefined,
      text,
      replyTo,
      reactions: [],
      pollVotes: new Map(),
      pinned: false,
      recalled: false,
    }
    messages.push(projected)
    if (!pending) bySeq.set(item.seq, projected)
  }

  for (const [seq, emojiMap] of reactionState) {
    const target = bySeq.get(seq)
    if (!target || target.recalled) continue
    const list: ReactionSummary[] = []
    for (const [emoji, users] of emojiMap) {
      if (users.size === 0) continue
      list.push({
        emoji,
        accounts: Array.from(users.keys()),
        names: Array.from(users.values()),
      })
    }
    target.reactions = list
  }

  for (const [seq, votes] of voteState) {
    const target = bySeq.get(seq)
    if (!target || target.recalled) continue
    const grouped = new Map<number, string[]>()
    for (const [account, option] of votes) {
      const voters = grouped.get(option) ?? []
      voters.push(account)
      grouped.set(option, voters)
    }
    target.pollVotes = grouped
  }

  for (const msg of messages) {
    const sender = msg.replyTo && bySeq.get(msg.replyTo.seq)?.senderName
    if (sender && msg.replyTo) msg.replyTo = { ...msg.replyTo, sender }
  }

  const media: ProjectedMediaItem[] = []
  const files: ProjectedFileItem[] = []
  const pinned: ProjectedMessage[] = []

  for (const msg of messages) {
    if (msg.recalled || !msg.seq) continue
    if (msg.pinned) pinned.push(msg)
    if (msg.rich?.kind === 'image') {
      for (const img of msg.rich.images) {
        media.push({ seq: msg.seq, kind: 'image', media: img, senderName: msg.senderName, ts: msg.ts })
      }
    } else if (msg.rich?.kind === 'video') {
      media.push({ seq: msg.seq, kind: 'video', media: msg.rich.video, senderName: msg.senderName, ts: msg.ts })
    } else if (msg.rich?.kind === 'file') {
      files.push({ seq: msg.seq, file: msg.rich.file, senderName: msg.senderName, ts: msg.ts })
    }
  }

  return { messages, bySeq, media: media.reverse(), files: files.reverse(), pinned: pinned.reverse() }
}
