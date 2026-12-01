import {
  AtSign, BarChart3, Bell, Bold, Code, CornerUpLeft, FileText, FileUp, Film,
  Image as ImageIcon, Italic, Loader2, LocateFixed, MapPin, Mic, Paperclip, Plus,
  SendHorizontal, Smile, Square, Trash2, X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent, KeyboardEvent } from 'react'
import styles from './Composer.module.css'
import { Button } from './ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from './ui/dropdown-menu'
import { Input } from './ui/input'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { useChat } from '../chat/chat-context'
import { accountLabel, avatarInitials, contactName, roomColor, roomTitle, senderLabel } from '../chat/naming'
import { explain, MAX_MEDIA_BYTES } from '../chat/protocol'
import {
  EMOJI_SET, fileExtension, formatBytes, formatDuration, summarizeProjected,
} from '../chat/rich-message'
import type { MediaRef, ReplyRef } from '../chat/rich-message'
import { roomKey } from '../chat/storage'
import { ENCRYPTED_MEDIA_OVERHEAD } from '../chat/encrypted-media'
import { uploadChatMedia, uploadChatVideo } from '../chat/media'
import { makeMediaPreview } from '../chat/media-preview'
import { claimVoicePlayback, releaseVoicePlayback } from '../chat/voice-focus'
import { voiceExtension } from '../chat/voice-format'
import { useVoiceRecorder } from '../chat/voice-recorder'

const MAX_BYTES = 65_536
const EMOJI_TABS = Object.keys(EMOJI_SET)

type DraftAttachment =
  | { kind: 'images'; files: { file: File; previewUrl: string }[] }
  | { kind: 'video'; file: File; previewUrl: string }
  | { kind: 'file'; file: File }

type ModalKind = 'none' | 'code' | 'location' | 'poll'

function previewUrls(attachment: DraftAttachment | null) {
  if (attachment?.kind === 'images') return attachment.files.map((entry) => entry.previewUrl)
  return attachment?.kind === 'video' ? [attachment.previewUrl] : []
}

function readDraft(key: string) {
  if (!key) return ''
  try {
    return localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}

function VoicePreview({ url }: { url: string }) {
  const audio = useRef<HTMLAudioElement>(null)
  const pause = useCallback(() => audio.current?.pause(), [])
  useEffect(() => () => releaseVoicePlayback(pause), [pause])
  return (
    <audio
      ref={audio}
      src={url}
      controls
      preload="metadata"
      aria-label="试听录音"
      className="min-w-0 flex-1"
      onPlay={() => claimVoicePlayback(pause)}
      onPause={() => releaseVoicePlayback(pause)}
      onEnded={() => releaseVoicePlayback(pause)}
    />
  )
}

function ToolButton({ label, onClick, disabled, children }: {
  label: string
  onClick?: () => void
  disabled?: boolean
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button className={styles.tool} onClick={onClick} disabled={disabled} aria-label={label} type="button">
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export function Composer() {
  const {
    client, active, identity, timelineReady, status, enterToSend,
    replyTo, setReplyTo, send, sendRich, sendIssue, remarks,
  } = useChat()
  const canAttach = Boolean(active && active.kind !== 'system')
  const roomId = active?.conversation_id ?? ''
  const key = active ? `lim.draft.${roomKey(identity, roomId)}` : ''
  const [value, setValue] = useState(() => readDraft(key))
  const [emojiTab, setEmojiTab] = useState(EMOJI_TABS[0])
  const [mentionOpen, setMentionOpen] = useState(false)
  const [attachment, setAttachment] = useState<DraftAttachment | null>(null)
  const staged = useRef<DraftAttachment | null>(null)
  const uploadAbort = useRef<AbortController>(null)
  const [uploadProgress, setUploadProgress] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')

  const voiceRecorder = useVoiceRecorder()
  const voiceState = voiceRecorder.state
  const voiceActive = voiceState.phase !== 'idle'
  const mediaLimit = MAX_MEDIA_BYTES - (active?.profile === 'mls' ? ENCRYPTED_MEDIA_OVERHEAD : 0)

  // 富消息弹窗状态
  const [modal, setModal] = useState<ModalKind>('none')
  const [codeLang, setCodeLang] = useState('tsx')
  const [codeBody, setCodeBody] = useState('')
  const [codeNote, setCodeNote] = useState('')
  const [locName, setLocName] = useState('')
  const [locAddr, setLocAddr] = useState('')
  const [locCoords, setLocCoords] = useState<{ lat: number; lng: number } | null>(null)
  const [locating, setLocating] = useState(false)
  const [pollQuestion, setPollQuestion] = useState('')
  const [pollOptions, setPollOptions] = useState(['', ''])

  const area = useRef<HTMLTextAreaElement>(null)
  const imageInput = useRef<HTMLInputElement>(null)
  const videoInput = useRef<HTMLInputElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const composing = useRef(false)

  const bytes = new TextEncoder().encode(value).length
  const oversized = bytes > MAX_BYTES
  const hasContent = Boolean(value.trim()) || Boolean(attachment)
  const canSend = timelineReady && Boolean(active) && active?.kind !== 'system' && !busy && !voiceActive && !sendIssue && !oversized && hasContent

  const members = (active?.members ?? []).filter((member) => member.account !== identity.account)

  useEffect(() => {
    if (!key) return
    try {
      if (value) localStorage.setItem(key, value)
      else localStorage.removeItem(key)
    } catch {
      // 浏览器禁用存储时草稿只保留在当前输入框。
    }
  }, [key, value])

  useEffect(() => {
    const element = area.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(180, element.scrollHeight)}px`
  }, [value])

  useEffect(() => {
    if (replyTo) area.current?.focus()
  }, [replyTo])

  useEffect(() => () => {
    for (const url of previewUrls(staged.current)) URL.revokeObjectURL(url)
  }, [])
  useEffect(() => () => uploadAbort.current?.abort(), [key])

  function replaceAttachment(next: DraftAttachment | null) {
    const retained = previewUrls(next)
    for (const url of previewUrls(staged.current)) {
      if (!retained.includes(url)) URL.revokeObjectURL(url)
    }
    staged.current = next
    setAttachment(next)
  }

  function currentReplyRef(): ReplyRef | undefined {
    if (!replyTo?.seq) return undefined
    return {
      seq: replyTo.seq,
      sender: 'status' in replyTo.raw ? accountLabel(identity) : senderLabel(replyTo.raw),
      preview: summarizeProjected(replyTo).slice(0, 80),
    }
  }

  function stageFiles(fileList: FileList | File[], preferred?: 'image' | 'video' | 'file') {
    if (!canAttach || busy || voiceActive) return
    const list = Array.from(fileList)
    if (list.length === 0) return
    for (const file of list) {
      if (file.size === 0) {
        setIssue(`文件「${file.name}」为空，无法发送。`)
        return
      }
      if (file.size > mediaLimit) {
        setIssue(`「${file.name}」超过 20 MB 上限。`)
        return
      }
    }
    setIssue('')
    const first = list[0]
    const isImages = preferred === 'image' || (!preferred && list.every((file) => file.type.startsWith('image/')))
    if (list.length > (isImages ? 4 : 1)) {
      setIssue(isImages ? '一次最多发送 4 张照片，请分批选择。' : '视频和文件请逐个选择发送。')
      return
    }
    if (isImages) {
      const picked = list.map((file) => ({ file, previewUrl: URL.createObjectURL(file) }))
      replaceAttachment({ kind: 'images', files: picked })
      return
    }
    const isVideo = preferred === 'video' || (!preferred && first.type.startsWith('video/'))
    if (isVideo) {
      replaceAttachment({ kind: 'video', file: first, previewUrl: URL.createObjectURL(first) })
      return
    }
    replaceAttachment({ kind: 'file', file: first })
  }

  async function submit() {
    if (!canSend || !active) return
    const text = value.trim()
    setBusy(true)
    setIssue('')
    try {
      if (!attachment) {
        if (!text) return
        await send(value)
        setValue('')
        area.current?.focus()
        return
      }

      if (!canAttach) return
      const controller = new AbortController()
      uploadAbort.current = controller
      const { signal } = controller
      const reply = currentReplyRef()
      const upload = (
        blob: Blob, name: string, mime: string, onProgress: (percent: number) => void = setUploadProgress,
      ) =>
        uploadChatMedia(client, identity.generation, active, blob, name, mime, signal, onProgress)
      const uploadVisual = async (
        file: File, name: string, mime: string, kind: 'image' | 'video',
        onProgress: (percent: number) => void = setUploadProgress,
      ): Promise<MediaRef> => {
        const preview = await makeMediaPreview(file, kind, signal)
        const small = preview && await upload(preview.blob, 'preview', preview.blob.type,
          (percent) => onProgress(Math.round(percent * 0.05)))
        const progress = (percent: number) => onProgress(small ? 5 + Math.round(percent * 0.95) : percent)
        const original = kind === 'video'
          ? await uploadChatVideo(client, identity.generation, active, file, name, mime, signal, progress)
          : await upload(file, name, mime, progress)
        if (!preview || !small) return original
        const { mediaId, mime: previewMime, encryption, size } = small
        return { ...original, preview: {
          mediaId, mime: previewMime, encryption, size, width: preview.width, height: preview.height,
        } }
      }
      if (attachment.kind === 'images') {
        const uploaded: MediaRef[] = []
        for (let i = 0; i < attachment.files.length; i += 1) {
          const file = attachment.files[i].file
          uploaded.push(await uploadVisual(
            file, file.name || `photo-${i + 1}.png`, file.type || 'image/png', 'image',
            (pct) => setUploadProgress(Math.round(((i + pct / 100) / attachment.files.length) * 100)),
          ))
        }
        signal.throwIfAborted()
        await sendRich({
          v: 1,
          lim_msg: true,
          kind: 'image',
          images: uploaded,
          ...(text ? { text } : {}),
          ...(reply ? { replyTo: reply } : {}),
        })
      } else if (attachment.kind === 'video') {
        const file = attachment.file
        const video = await uploadVisual(file, file.name || 'video.mp4', file.type || 'video/mp4', 'video')
        signal.throwIfAborted()
        await sendRich({
          v: 1,
          lim_msg: true,
          kind: 'video',
          video,
          ...(text ? { text } : {}),
          ...(reply ? { replyTo: reply } : {}),
        })
      } else {
        const file = attachment.file
        const media = await upload(file, file.name || 'file', file.type || 'application/octet-stream')
        signal.throwIfAborted()
        await sendRich({
          v: 1,
          lim_msg: true,
          kind: 'file',
          file: { ...media, ext: fileExtension(media.name, media.mime) },
          ...(text ? { text } : {}),
          ...(reply ? { replyTo: reply } : {}),
        })
      }
      replaceAttachment(null)
      setValue('')
      area.current?.focus()
    } catch (error) {
      setIssue(explain(error))
    } finally {
      uploadAbort.current = null
      setUploadProgress(null)
      setBusy(false)
    }
  }

  async function submitVoice() {
    if (!active || !timelineReady || busy || sendIssue || voiceState.phase !== 'preview') return
    const { blob, codec, duration, waveform } = voiceState.draft
    const filename = `voice-${Date.now()}.${voiceExtension(blob.type)}`
    setBusy(true)
    setIssue('')
    try {
      const voice = await uploadChatMedia(
        client, identity.generation, active, blob, filename, blob.type,
        new AbortController().signal, setUploadProgress,
      )
      const reply = currentReplyRef()
      await sendRich({
        v: 1,
        lim_msg: true,
        kind: 'voice',
        voice: { ...voice, codec, duration, waveform },
        ...(reply ? { replyTo: reply } : {}),
      })
      voiceRecorder.discard()
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setUploadProgress(null)
      setBusy(false)
    }
  }

  function insert(text: string, wrap?: string) {
    const element = area.current
    if (!element) {
      setValue((current) => current + (wrap ? `${wrap}${text}${wrap}` : text))
      return
    }
    const start = element.selectionStart ?? value.length
    const end = element.selectionEnd ?? value.length
    const selected = value.slice(start, end)
    const inserted = wrap ? `${wrap}${selected || text}${wrap}` : text
    setValue(value.slice(0, start) + inserted + value.slice(end))
    requestAnimationFrame(() => {
      element.focus()
      const caret = start + inserted.length
      element.setSelectionRange(caret, caret)
    })
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Escape' && replyTo) {
      setReplyTo(null)
      return
    }
    if (event.key === '@' && members.length > 0) {
      setMentionOpen(true)
    }
    const isSendTrigger = enterToSend
      ? (event.key === 'Enter' && !event.shiftKey)
      : (event.key === 'Enter' && (event.metaKey || event.ctrlKey))
    if (isSendTrigger && !composing.current && event.keyCode !== 229) {
      event.preventDefault()
      void submit()
    }
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files)
    if (files.length > 0) {
      event.preventDefault()
      stageFiles(files)
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    if (event.dataTransfer.files.length > 0) {
      stageFiles(event.dataTransfer.files)
    }
  }

  async function sendCodeSnippet() {
    if (!codeBody.trim() || busy) return
    setBusy(true)
    setIssue('')
    try {
      const reply = currentReplyRef()
      await sendRich({
        v: 1,
        lim_msg: true,
        kind: 'code',
        code: { lang: codeLang.trim() || 'text', content: codeBody },
        ...(codeNote.trim() ? { text: codeNote.trim() } : {}),
        ...(reply ? { replyTo: reply } : {}),
      })
      setCodeBody('')
      setCodeNote('')
      setModal('none')
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setBusy(false)
    }
  }

  function locateMe() {
    if (!navigator.geolocation) {
      setIssue('当前浏览器不支持定位，请手动填写地点名称。')
      return
    }
    setLocating(true)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude })
        if (!locName.trim()) setLocName('我的当前位置')
        if (!locAddr.trim()) setLocAddr(`纬度 ${pos.coords.latitude.toFixed(4)} · 经度 ${pos.coords.longitude.toFixed(4)}`)
        setLocating(false)
      },
      () => {
        setLocating(false)
        setIssue('获取定位失败，你可以直接手动填写地点。')
      },
      { timeout: 8000 },
    )
  }

  async function sendLocationCard() {
    if (!locName.trim() || busy) return
    setBusy(true)
    setIssue('')
    try {
      const reply = currentReplyRef()
      await sendRich({
        v: 1,
        lim_msg: true,
        kind: 'location',
        location: {
          name: locName.trim(),
          address: locAddr.trim() || '自定义分享位置',
          ...(locCoords ? { lat: locCoords.lat, lng: locCoords.lng } : {}),
        },
        ...(reply ? { replyTo: reply } : {}),
      })
      setLocName('')
      setLocAddr('')
      setLocCoords(null)
      setModal('none')
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setBusy(false)
    }
  }

  async function sendPollCard() {
    const cleanOptions = pollOptions.map((item) => item.trim()).filter(Boolean)
    if (!pollQuestion.trim() || cleanOptions.length < 2 || busy) return
    setBusy(true)
    setIssue('')
    try {
      const reply = currentReplyRef()
      await sendRich({
        v: 1,
        lim_msg: true,
        kind: 'poll',
        poll: { question: pollQuestion.trim(), options: cleanOptions },
        ...(reply ? { replyTo: reply } : {}),
      })
      setPollQuestion('')
      setPollOptions(['', ''])
      setModal('none')
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setBusy(false)
    }
  }

  if (active?.kind === 'system') {
    return (
      <div className={styles.wrap}>
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-border bg-card px-4 py-3 text-xs font-bold text-muted-foreground">
          <Bell size={15} className="text-coral" aria-hidden="true" />
          系统通知频道，无法回复。
        </div>
      </div>
    )
  }

  return (
    <div
      className={styles.wrap}
      onDragOver={(event) => { event.preventDefault(); if (canAttach && !busy && !voiceActive) setDragging(true) }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <input ref={imageInput} type="file" accept="image/*" multiple className="hidden"
        onChange={(event) => { if (event.target.files) stageFiles(event.target.files, 'image'); event.target.value = '' }} />
      <input ref={videoInput} type="file" accept="video/*" className="hidden"
        onChange={(event) => { if (event.target.files) stageFiles(event.target.files, 'video'); event.target.value = '' }} />
      <input ref={fileInput} type="file" className="hidden"
        onChange={(event) => { if (event.target.files) stageFiles(event.target.files, 'file'); event.target.value = '' }} />

      <div className={styles.box} style={dragging ? { borderColor: 'var(--tide)', boxShadow: '0 0 0 2px color-mix(in oklab, var(--tide) 25%, transparent)' } : undefined}>
        {/* 回复上下文 */}
        {replyTo && (
          <div className={styles.contextBar}>
            <span className={styles.contextLine} style={{ ['--c' as string]: roomColor(replyTo.senderId) }} />
            <span className="text-muted-foreground"><CornerUpLeft size={14} /></span>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-extrabold" style={{ color: roomColor(replyTo.senderId) }}>
                回复 {replyTo.senderName}
              </div>
              <div className="truncate text-xs text-muted-foreground">
                {summarizeProjected(replyTo)}
              </div>
            </div>
            <button
              type="button"
              className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted"
              onClick={() => setReplyTo(null)}
              aria-label="取消回复"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* 待发媒体预览 */}
        {attachment && (
          <div className="flex items-center gap-2.5 px-3.5 pt-3" style={{ animation: 'tide-fade-in 0.18s var(--ease-spring) both' }}>
            {attachment.kind === 'images' ? (
              <div className="flex flex-wrap gap-2">
                {attachment.files.map((entry, idx) => (
                  <div key={entry.previewUrl} className="relative size-16 overflow-hidden rounded-xl border border-border">
                    <img src={entry.previewUrl} alt={entry.file.name} className="size-full object-cover" />
                    <button
                      type="button"
                      className="absolute right-0.5 top-0.5 grid size-5 place-items-center rounded-full bg-black/65 text-white"
                      onClick={() => {
                        const rest = attachment.files.filter((_, i) => i !== idx)
                        replaceAttachment(rest.length > 0 ? { kind: 'images', files: rest } : null)
                      }}
                      disabled={busy}
                      aria-label="移除图片"
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            ) : attachment.kind === 'video' ? (
              <div className="flex flex-1 items-center gap-2.5 rounded-xl bg-muted px-3 py-2">
                <Film size={18} className="shrink-0 text-tide" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-bold">{attachment.file.name}</div>
                  <div className="text-[11px] text-muted-foreground">视频 · {formatBytes(attachment.file.size)}</div>
                </div>
                <button type="button" disabled={busy} onClick={() => replaceAttachment(null)} aria-label="移除视频"
                  className="grid size-6 place-items-center rounded-md hover:bg-accent">
                  <X size={14} />
                </button>
              </div>
            ) : (
              <div className="flex flex-1 items-center gap-2.5 rounded-xl bg-muted px-3 py-2">
                <FileText size={18} className="shrink-0 text-tide" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-bold">{attachment.file.name}</div>
                  <div className="text-[11px] text-muted-foreground">文件 · {formatBytes(attachment.file.size)}</div>
                </div>
                <button type="button" disabled={busy} onClick={() => replaceAttachment(null)} aria-label="移除文件"
                  className="grid size-6 place-items-center rounded-md hover:bg-accent">
                  <X size={14} />
                </button>
              </div>
            )}
          </div>
        )}

        {/* 上传进度 */}
        {uploadProgress !== null && (
          <div className="px-4 pt-2">
            <div className="flex items-center justify-between text-[11px] font-bold text-tide">
              <span className="inline-flex items-center gap-1.5"><Loader2 size={12} className="animate-spin" /> 正在上传媒体…</span>
              <span>{uploadProgress}%</span>
            </div>
            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div className="h-full rounded-full bg-tide transition-all duration-150" style={{ width: `${uploadProgress}%` }} />
            </div>
          </div>
        )}

        {voiceState.phase === 'recording' ? (
          <div className={styles.recording}>
            <span className={styles.recDot} aria-hidden="true" />
            <span className="text-sm font-extrabold tabular-nums" aria-label="剩余录音时间">
              {formatDuration(voiceState.remaining)}
            </span>
            <div className={styles.recWave} aria-hidden="true">
              {voiceState.bars.map((level, index) => (
                <i key={index} style={{ height: `${Math.round(level * 100)}%`, animation: 'none' }} />
              ))}
            </div>
            <ToolButton label="丢弃录音" onClick={voiceRecorder.discard}><Trash2 size={16} /></ToolButton>
            <button type="button" className={styles.send} onClick={voiceRecorder.stop}>
              <Square size={14} /> 停止录音
            </button>
          </div>
        ) : voiceState.phase === 'preview' ? (
          <div className={`${styles.recording} flex-wrap`}>
            <VoicePreview url={voiceState.draft.url} />
            <ToolButton label="丢弃录音" disabled={busy} onClick={() => {
              voiceRecorder.discard()
              setIssue('')
            }}><Trash2 size={16} /></ToolButton>
            <button
              type="button"
              className={styles.send}
              disabled={busy || !timelineReady || Boolean(sendIssue)}
              onClick={() => void submitVoice()}
            >
              {busy ? <Loader2 size={15} className="animate-spin" /> : <SendHorizontal size={15} />}
              {busy ? '发送中' : '发送语音'}
            </button>
          </div>
        ) : voiceState.phase === 'requesting' || voiceState.phase === 'stopping' ? (
          <div className={styles.recording}>
            <span className="inline-flex flex-1 items-center gap-2 text-sm" role="status">
              <Loader2 size={16} className="animate-spin" />
              {voiceState.phase === 'requesting' ? '正在请求麦克风权限…' : '正在准备试听…'}
            </span>
            <ToolButton label="取消录音" onClick={voiceRecorder.discard}><X size={16} /></ToolButton>
          </div>
        ) : (
          <>
            <textarea
              ref={area}
              className={styles.textarea}
              rows={1}
              value={value}
              aria-label="消息正文"
              aria-invalid={oversized || Boolean(issue)}
              placeholder={active
                ? attachment ? '添加图片/媒体说明（可选）…'
                  : active.kind === 'self' ? '记点什么，或拖拽照片、视频、文件到这里…'
                    : `发消息到 ${roomTitle(active, identity.account, remarks)}…`
                : '选择一个会话开始对话'}
              disabled={!timelineReady || !active || busy}
              onChange={(event) => { setValue(event.target.value); setIssue('') }}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              onCompositionStart={() => { composing.current = true }}
              onCompositionEnd={() => { composing.current = false }}
            />
            <div className={styles.toolbar}>
              {/* 5 分类表情 */}
              <Popover>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <PopoverTrigger asChild>
                      <button className={styles.tool} aria-label="表情" type="button">
                        <Smile size={18} />
                      </button>
                    </PopoverTrigger>
                  </TooltipTrigger>
                  <TooltipContent>表情</TooltipContent>
                </Tooltip>
                <PopoverContent side="top" align="start" className="w-[min(20rem,calc(100vw-24px))] p-2">
                  <div className="mb-2 grid grid-cols-5 gap-1 rounded-lg bg-muted p-1">
                    {EMOJI_TABS.map((tabName) => (
                      <button
                        key={tabName}
                        type="button"
                        onClick={() => setEmojiTab(tabName)}
                        className={`rounded-md py-1 text-[11px] font-bold ${emojiTab === tabName ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground'}`}
                      >
                        {tabName}
                      </button>
                    ))}
                  </div>
                  <div className="grid max-h-44 grid-cols-8 gap-0.5 overflow-y-auto">
                    {(EMOJI_SET[emojiTab] ?? []).map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        className="grid size-8 place-items-center rounded-lg text-lg transition-transform hover:scale-110 hover:bg-accent"
                        onClick={() => insert(emoji)}
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>

              {/* 附件菜单 */}
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <button className={styles.tool} aria-label="发送附件" type="button" disabled={busy}>
                        <Paperclip size={18} />
                      </button>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent>照片 / 视频 / 文件 / 投票</TooltipContent>
                </Tooltip>
                <DropdownMenuContent side="top" align="start" className="w-44">
                  <DropdownMenuLabel>媒体与文件</DropdownMenuLabel>
                  <DropdownMenuItem disabled={!canAttach} onSelect={() => imageInput.current?.click()}>
                    <ImageIcon /> 照片（最多 4 张）
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={!canAttach} onSelect={() => videoInput.current?.click()}>
                    <Film /> 视频
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={!canAttach} onSelect={() => fileInput.current?.click()}>
                    <FileUp /> 文件
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>更多</DropdownMenuLabel>
                  <DropdownMenuItem onSelect={() => setModal('code')}>
                    <Code /> 代码片段
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setModal('location')}>
                    <MapPin /> 分享位置
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setModal('poll')}>
                    <BarChart3 /> 发起投票
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              {/* 快捷选图 */}
              {canAttach && <ToolButton label="分享照片" onClick={() => imageInput.current?.click()} disabled={busy}>
                <ImageIcon size={18} />
              </ToolButton>}

              {/* 提及成员 */}
              {members.length > 0 && (
                <Popover open={mentionOpen} onOpenChange={setMentionOpen}>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <PopoverTrigger asChild>
                        <button className={styles.tool} aria-label="提及成员" type="button">
                          <AtSign size={18} />
                        </button>
                      </PopoverTrigger>
                    </TooltipTrigger>
                    <TooltipContent>提及成员</TooltipContent>
                  </Tooltip>
                  <PopoverContent side="top" align="start" className="w-60 p-1.5">
                    <div className="px-2 py-1 text-[11px] font-extrabold uppercase tracking-wider text-muted-foreground">提及成员</div>
                    {members.map((member) => (
                      <button
                        key={member.account}
                        type="button"
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                        onClick={() => {
                          const handle = member.display_name || member.username
                          const trimmed = value.endsWith('@') ? value.slice(0, -1) : value
                          setValue(`${trimmed}@${handle} `)
                          setMentionOpen(false)
                          area.current?.focus()
                        }}
                      >
                        <span
                          className="grid size-6 shrink-0 place-items-center rounded-full text-[10px] font-extrabold text-white"
                          style={{ background: roomColor(member.account) }}
                        >
                          {avatarInitials(contactName(member, remarks))}
                        </span>
                        <span className="truncate text-xs font-bold">{contactName(member, remarks)}</span>
                        <span className="ml-auto text-[11px] text-muted-foreground">@{member.username}</span>
                      </button>
                    ))}
                  </PopoverContent>
                </Popover>
              )}

              <span className="mx-1 hidden h-5 w-px bg-border sm:inline-block" />
              <div className="hidden items-center gap-0.5 sm:flex">
                <ToolButton label="加粗" onClick={() => insert('文本', '**')}><Bold size={16} /></ToolButton>
                <ToolButton label="斜体" onClick={() => insert('文本', '_')}><Italic size={16} /></ToolButton>
                <ToolButton label="行内代码" onClick={() => insert('code', '`')}><Code size={16} /></ToolButton>
              </div>

              {hasContent || busy || !canAttach ? (
                <button className={styles.send} onClick={() => void submit()} disabled={!canSend} type="button">
                  {busy ? <Loader2 size={15} className="animate-spin" /> : <SendHorizontal size={15} />}
                  {busy ? '发送中' : status.state === 'offline' ? '排队' : '发送'}
                </button>
              ) : (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      className={`${styles.tool} ml-auto`}
                      style={{ color: 'var(--coral)' }}
                      onClick={() => { setIssue(''); void voiceRecorder.start() }}
                      disabled={!timelineReady || !active}
                      aria-label="录制语音消息"
                      type="button"
                    >
                      <Mic size={18} />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>发送语音消息</TooltipContent>
                </Tooltip>
              )}
            </div>
          </>
        )}
      </div>

      <div className={styles.hint} data-has-alert={oversized || Boolean(issue || voiceRecorder.recordingError || sendIssue) || undefined}>
        <span data-error={oversized || Boolean(issue || voiceRecorder.recordingError || sendIssue)}>
          {issue || voiceRecorder.recordingError || sendIssue || (oversized ? '消息内容过长，请精简后再发。' : status.state === 'offline' ? '当前离线，消息将在联网后自动发送。' : (
            <span className={styles.desktopHint}>
              {enterToSend ? <><kbd>Enter</kbd> 发送 · <kbd>Shift</kbd>+<kbd>Enter</kbd> 换行</>
                : <><kbd>Ctrl/⌘</kbd>+<kbd>Enter</kbd> 发送 · <kbd>Enter</kbd> 换行</>}
              {canAttach && ' · 可拖拽或粘贴媒体'}
            </span>
          ))}
        </span>
        <span>{value.length > 0 && `${value.length} 字`}</span>
      </div>

      {/* 代码片段弹窗 */}
      {modal === 'code' && (
        <div className={styles.modalBackdrop}
          onMouseDown={(event) => { if (event.target === event.currentTarget) setModal('none') }}>
          <section className={`${styles.modalSheet} max-w-lg`}>
            <div className={styles.modalHandle} aria-hidden="true" />
            <header className="mb-3 flex items-center justify-between">
              <h3 className="text-base font-extrabold">发送代码片段</h3>
              <Button variant="ghost" size="icon-sm" onClick={() => setModal('none')} aria-label="关闭"><X /></Button>
            </header>
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label className="text-xs font-bold">语言</label>
                  <Input value={codeLang} onChange={(e) => setCodeLang(e.target.value)} placeholder="tsx / cpp / sql" className="mt-1" />
                </div>
                <div>
                  <label className="text-xs font-bold">说明（可选）</label>
                  <Input value={codeNote} onChange={(e) => setCodeNote(e.target.value)} placeholder="给这段代码加一句备注" className="mt-1" />
                </div>
              </div>
              <div>
                <label className="text-xs font-bold">代码内容</label>
                <textarea
                  rows={8}
                  value={codeBody}
                  onChange={(e) => setCodeBody(e.target.value)}
                  placeholder="粘贴或输入代码…"
                  className="mt-1 w-full rounded-xl border border-border bg-muted p-3 font-mono text-sm outline-none focus:border-tide md:text-xs"
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setModal('none')}>取消</Button>
                <Button disabled={!codeBody.trim() || busy} onClick={() => void sendCodeSnippet()}>
                  <SendHorizontal size={14} /> 发送代码
                </Button>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* 分享位置弹窗 */}
      {modal === 'location' && (
        <div className={styles.modalBackdrop}
          onMouseDown={(event) => { if (event.target === event.currentTarget) setModal('none') }}>
          <section className={`${styles.modalSheet} max-w-md`}>
            <div className={styles.modalHandle} aria-hidden="true" />
            <header className="mb-3 flex items-center justify-between">
              <h3 className="text-base font-extrabold">分享位置</h3>
              <Button variant="ghost" size="icon-sm" onClick={() => setModal('none')} aria-label="关闭"><X /></Button>
            </header>
            <div className="space-y-3">
              <Button type="button" variant="secondary" className="w-full justify-center" disabled={locating} onClick={locateMe}>
                {locating ? <Loader2 size={14} className="animate-spin" /> : <LocateFixed size={14} />}
                {locating ? '正在获取定位…' : '使用当前位置'}
              </Button>
              <div>
                <label className="text-xs font-bold">地点名称</label>
                <Input value={locName} onChange={(e) => setLocName(e.target.value)} placeholder="例如：白城沙滩" className="mt-1" />
              </div>
              <div>
                <label className="text-xs font-bold">详细地址</label>
                <Input value={locAddr} onChange={(e) => setLocAddr(e.target.value)} placeholder="街道或补充说明" className="mt-1" />
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setModal('none')}>取消</Button>
                <Button disabled={!locName.trim() || busy} onClick={() => void sendLocationCard()}>
                  <MapPin size={14} /> 发送位置
                </Button>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* 发起投票弹窗 */}
      {modal === 'poll' && (
        <div className={styles.modalBackdrop}
          onMouseDown={(event) => { if (event.target === event.currentTarget) setModal('none') }}>
          <section className={`${styles.modalSheet} max-w-md`}>
            <div className={styles.modalHandle} aria-hidden="true" />
            <header className="mb-3 flex items-center justify-between">
              <h3 className="text-base font-extrabold">发起投票</h3>
              <Button variant="ghost" size="icon-sm" onClick={() => setModal('none')} aria-label="关闭"><X /></Button>
            </header>
            <div className="space-y-3">
              <div>
                <label className="text-xs font-bold">投票主题</label>
                <Input value={pollQuestion} onChange={(e) => setPollQuestion(e.target.value)} placeholder="例如：周五聚餐吃什么？" className="mt-1" />
              </div>
              <div className="space-y-2">
                <label className="text-xs font-bold">选项（至少 2 项）</label>
                {pollOptions.map((opt, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <Input
                      value={opt}
                      onChange={(e) => setPollOptions((list) => list.map((item, i) => (i === idx ? e.target.value : item)))}
                      placeholder={`选项 ${idx + 1}`}
                    />
                    {pollOptions.length > 2 && (
                      <Button variant="ghost" size="icon-sm" onClick={() => setPollOptions((list) => list.filter((_, i) => i !== idx))} aria-label="删除选项">
                        <X size={14} />
                      </Button>
                    )}
                  </div>
                ))}
                {pollOptions.length < 6 && (
                  <Button type="button" variant="secondary" size="sm" onClick={() => setPollOptions((list) => [...list, ''])}>
                    <Plus size={14} /> 添加选项
                  </Button>
                )}
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setModal('none')}>取消</Button>
                <Button
                  disabled={!pollQuestion.trim() || pollOptions.filter((o) => o.trim()).length < 2 || busy}
                  onClick={() => void sendPollCard()}
                >
                  <BarChart3 size={14} /> 发布投票
                </Button>
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
