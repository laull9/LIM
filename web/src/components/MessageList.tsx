import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Virtuoso } from 'react-virtuoso'
import type { VirtuosoHandle } from 'react-virtuoso'
import { ArrowDown, Loader2 } from 'lucide-react'
import styles from './Message.module.css'
import { MessageBubble } from './MessageBubble'
import { VoicePlaybackScope } from './VoicePlayer'
import { WaveLine } from './WaveDecor'
import { useChat } from '../chat/chat-context'
import { formatDayDivider, sameCalendarDay } from '../chat/rich-message'
import type { ProjectedMessage } from '../chat/rich-message'

const START = 1_000_000_000
const THRESHOLD = 66
const GROUP_GAP_MS = 5 * 60_000

interface ListContext {
  loading: boolean
  canLoadOlder: boolean
  load: () => void
}

function ListHeader({ context }: { context?: ListContext }) {
  const { loading, canLoadOlder, load } = context!
  return (
    <div className="flex flex-col items-center justify-center py-5 text-muted-foreground">
      {loading ? (
        <span className="inline-flex items-center gap-2 text-xs font-bold">
          <Loader2 size={14} className="animate-spin" /> 加载更早的消息…
        </span>
      ) : canLoadOlder ? (
        <button
          type="button"
          className="text-[11px] font-bold opacity-70 transition-opacity hover:opacity-100"
          onClick={load}
        >
          加载更早的消息
        </button>
      ) : (
        <div className="flex flex-col items-center gap-2 py-6">
          <WaveLine className="w-20 text-tide" />
          <span className="text-xs font-bold">没有更早的消息了</span>
        </div>
      )}
    </div>
  )
}

function ListFooter() {
  return <div className="min-h-[44px] px-6 pb-4 pt-2" />
}

function EmptyPlaceholder() {
  const { active, chatSearch, setChatSearch, canLoadOlder, loadOlderMessages, olderBusy } = useChat()
  if (chatSearch.trim()) return (
    <div className="grid h-full place-content-center justify-items-center gap-2 px-6 text-center text-sm">
      <p>已加载的消息里没有找到“{chatSearch.trim()}”。</p>
      {canLoadOlder && <button className="text-tide" disabled={olderBusy} onClick={loadOlderMessages}>
        {olderBusy ? '正在加载…' : '加载更早的消息继续查找'}
      </button>}
      <button className="text-tide" onClick={() => setChatSearch('')}>清除关键词</button>
    </div>
  )
  if (active?.kind === 'self') return <p role="status" className="grid h-full place-content-center px-6 text-center text-sm text-muted-foreground">
    在下方写下第一条笔记，也可以保存照片或文件。
  </p>
  if (active?.kind === 'system') return (
    <p role="status" className="grid h-full place-content-center text-sm text-muted-foreground">暂无系统通知</p>
  )
  return (
    <div className="flex h-full flex-col items-center justify-center px-8 text-center">
      <svg viewBox="0 0 160 80" className="mb-4 w-40" style={{ animation: 'tide-wave-drift 6s ease-in-out infinite alternate' }} aria-hidden="true">
        <path d="M0 40c13-14 27-14 40 0s27 14 40 0 27-14 40 0 27 14 40 0" fill="none" stroke="var(--tide)" strokeWidth="3" strokeLinecap="round" />
        <path d="M0 58c13-14 27-14 40 0s27 14 40 0 27-14 40 0 27 14 40 0" fill="none" stroke="var(--coral)" strokeWidth="3" strokeLinecap="round" opacity=".8" />
      </svg>
      <h3 className="text-base font-extrabold">开始聊天吧</h3>
      <p className="mt-1 max-w-xs text-sm leading-relaxed text-muted-foreground">
        发一条消息，或分享照片、语音与文件。
      </p>
    </div>
  )
}

const COMPONENTS = { Header: ListHeader, Footer: ListFooter, EmptyPlaceholder }

export function MessageList() {
  const { timelineReady, timelineError, position, active, readSeq, locatedSeq, visibleMessages, chatSearch, status } = useChat()
  const waiting = !timelineReady || readSeq === undefined || (!visibleMessages.length && !chatSearch && status.state !== 'blocked' && active
    && (!position || BigInt(position.after) < BigInt(active.last_seq)))
  if (waiting && !timelineError) return <p role="status" className="m-auto text-xs text-muted-foreground">加载中…</p>
  if (timelineError) return <p role="alert" className="m-auto text-sm text-destructive">消息加载失败，请重试。</p>
  return <RoomTimeline key={active?.conversation_id + '/' + (locatedSeq ?? '')} initialRead={readSeq ?? '0'} />
}

function RoomTimeline({ initialRead }: { initialRead: string }) {
  const {
    active, visibleMessages, prepended, canLoadOlder, olderBusy, loadOlderMessages, workspace,
    lightbox, infoOpen, chatSearch, locatedSeq, openRoom, markSeen,
  } = useChat()
  const canvas = useRef<HTMLDivElement>(null)
  const [boundary] = useState(initialRead)
  const firstUnread = active?.kind === 'self' ? undefined : visibleMessages.find((message) => !message.own && !message.recalled && message.seq && BigInt(message.seq) > BigInt(boundary))?.seq
  const anchor = locatedSeq ?? firstUnread
  const initialIndex = anchor ? visibleMessages.findIndex((message) => message.seq === anchor) : -1
  const [initialAnchor] = useState(initialIndex >= 0 ? anchor : null)
  const reachedAnchor = useRef(!initialAnchor)
  const visibleObserver = useRef<IntersectionObserver | null>(null)
  const observeRow = useCallback((element: HTMLDivElement | null) => {
    if (!element?.dataset.readSeq) return
    visibleObserver.current?.observe(element)
    return () => visibleObserver.current?.unobserve(element)
  }, [])
  const onSeen = useRef(markSeen)
  useEffect(() => { onSeen.current = markSeen }, [markSeen])
  const readEnabled = workspace === 'none' && !lightbox && !infoOpen && !chatSearch.trim() && !locatedSeq
  useEffect(() => {
    const root = canvas.current
    if (!readEnabled || !root) return
    const selector = '[data-read-seq]'
    const onVisible = (entries: IntersectionObserverEntry[]) => {
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return
      const shown = entries.filter((entry) => entry.isIntersecting && entry.intersectionRect.height > 0)
        .map((entry) => (entry.target as HTMLElement).dataset.readSeq!)
      if (!reachedAnchor.current && initialAnchor && shown.includes(initialAnchor)) reachedAnchor.current = true
      if (shown.length && reachedAnchor.current) onSeen.current(shown.reduce((a, b) => BigInt(a) > BigInt(b) ? a : b))
    }
    const observer = new IntersectionObserver(onVisible, { root })
    const observe = () => root.querySelectorAll(selector).forEach((entry) => observer.observe(entry))
    const refresh = () => { observer.disconnect(); observe() }
    visibleObserver.current = observer
    observe()
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      observer.disconnect(); visibleObserver.current = null
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [readEnabled, initialAnchor])
  const virtuoso = useRef<VirtuosoHandle>(null)
  const scroller = useRef<HTMLElement | null>(null)
  const followEnd = useRef(false)
  const frame = useRef(0)
  const [atBottom, setAtBottom] = useState(true)
  const setScroller = useCallback((element: HTMLElement | Window | null) => {
    scroller.current = element instanceof HTMLElement ? element : null
  }, [])
  const alignEnd = useCallback(() => {
    if (!followEnd.current) return
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      if (followEnd.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
    })
  }, [])
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  const manualScroll = () => { followEnd.current = false; reachedAnchor.current = true }
  const [flashSeq, setFlashSeq] = useState('')

  const load = useCallback(() => {
    if (!olderBusy) loadOlderMessages()
  }, [olderBusy, loadOlderMessages])

  const jumpToSeq = useCallback((seq: string) => {
    const idx = visibleMessages.findIndex((m) => m.seq === seq)
    if (idx < 0) return
    virtuoso.current?.scrollToIndex({ index: idx, align: 'center', behavior: 'smooth' })
    setFlashSeq(seq)
    window.setTimeout(() => setFlashSeq((current) => (current === seq ? '' : current)), 1600)
  }, [visibleMessages])

  const context = useMemo<ListContext>(
    () => ({ loading: olderBusy, canLoadOlder, load }),
    [olderBusy, canLoadOlder, load],
  )

  return (
    <div ref={canvas} className={styles.canvas} onWheelCapture={manualScroll} onTouchStartCapture={manualScroll}
      onPointerDownCapture={manualScroll} onKeyDownCapture={manualScroll}>
      <VoicePlaybackScope />
      {locatedSeq && <div className="absolute inset-x-0 top-0 z-10 flex items-center justify-center gap-3 bg-card/95 p-1 text-xs">
        <span>{initialIndex >= 0 ? '已定位到搜索结果' : '该消息已过期或此设备尚未保存'}</span>
        <button type="button" className="font-bold text-tide" onClick={() => active && openRoom(active.conversation_id)}>返回阅读位置</button>
      </div>}

      <Virtuoso<ProjectedMessage, ListContext>
        ref={virtuoso}
        scrollerRef={setScroller}
        totalListHeightChanged={alignEnd}
        className="absolute inset-0"
        data={visibleMessages}
        context={context}
        firstItemIndex={START - prepended}
        initialTopMostItemIndex={initialIndex >= 0 ? { index: initialIndex, align: locatedSeq ? 'center' : 'start' } : { index: 'LAST', align: 'end' }}
        followOutput={(isAtBottom) => (isAtBottom && !locatedSeq ? 'auto' : false)}
        atBottomStateChange={setAtBottom}
        atBottomThreshold={THRESHOLD}
        alignToBottom
        increaseViewportBy={{ top: 600, bottom: 300 }}
        computeItemKey={(_index, item) => item.seq ?? `pending:${item.id}`}
        components={COMPONENTS}
        itemContent={(index, msg) => {
          const pos = index - (START - prepended)
          const prev = visibleMessages[pos - 1]
          const next = visibleMessages[pos + 1]
          const showDay = !prev || !sameCalendarDay(prev.ts, msg.ts)
          const samePrev = Boolean(
            prev && !showDay && prev.senderId === msg.senderId && prev.kind !== 'system'
            && !prev.recalled && (msg.ts - prev.ts) <= GROUP_GAP_MS,
          )
          const sameNext = Boolean(
            next && sameCalendarDay(msg.ts, next.ts) && next.senderId === msg.senderId
            && next.kind !== 'system' && !next.recalled && (next.ts - msg.ts) <= GROUP_GAP_MS,
          )
          return (
            <>
              {showDay && (
                <div className={styles.day}>
                  <span className={styles.dayChip}>{formatDayDivider(msg.ts)}</span>
                </div>
              )}
              {msg.seq && msg.seq === firstUnread && !locatedSeq && !chatSearch && <p className="my-2 text-center text-xs font-bold text-tide">以下是未读消息</p>}
              <div ref={observeRow} data-read-seq={msg.seq}>
                <MessageBubble
                  msg={msg}
                  first={!samePrev}
                  last={!sameNext}
                  highlighted={Boolean(msg.seq && (msg.seq === flashSeq || msg.seq === locatedSeq))}
                  onJump={jumpToSeq}
                />
              </div>
            </>
          )
        }}
      />
      {!atBottom && visibleMessages.length > 0 && (
        <button
          className={styles.toBottom}
          onClick={() => { followEnd.current = true; alignEnd() }}
        >
          <ArrowDown size={14} /> 回到最新
        </button>
      )}
    </div>
  )
}
