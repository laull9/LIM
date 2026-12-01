import { ArrowLeft, Bell, Bookmark, Info, RefreshCw, RotateCcw, Search, Users, X } from 'lucide-react'
import { useRef } from 'react'
import { CallButton } from './CallOverlay'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { useChat } from '../chat/chat-context'
import { avatarInitials, roomColor, roomSubtitle, roomTitle } from '../chat/naming'

const STATUS_LABEL = { offline: '离线', loading: '同步中', blocked: '已暂停' } as const

/** 会话头部：头像、标题、搜索、通话与信息面板开关。 */
export function ChatHeader() {
  const {
    active, identity, status, closeRoom, refresh, infoOpen, setInfoOpen, retry,
    chatSearchOpen, setChatSearchOpen, chatSearch, setChatSearch, visibleMessages, remarks,
  } = useChat()
  const searchButton = useRef<HTMLButtonElement>(null)
  if (!active) return null
  const id = active.conversation_id
  const title = roomTitle(active, identity.account, remarks)
  const bg = roomColor(id, active.kind)

  function closeSearch() {
    setChatSearch('')
    setChatSearchOpen(false)
    searchButton.current?.focus()
  }

  return (
    <header className="shrink-0 border-b border-border bg-card pt-[env(safe-area-inset-top)]">
      <div className="flex h-[58px] items-center gap-2.5 px-3 sm:px-5 md:h-[68px] md:gap-3">
        <Button variant="ghost" size="icon" className="-ml-1 md:hidden" onClick={closeRoom} aria-label="返回会话列表">
          <ArrowLeft />
        </Button>

        <span
          className="grid size-[38px] shrink-0 place-items-center text-white transition-transform duration-150 md:size-[42px]"
          style={{ background: bg, borderRadius: active.kind === 'direct' ? 999 : 14 }}
          aria-hidden="true"
        >
          {active.kind === 'system' ? <Bell size={18} />
            : active.kind === 'self' ? <Bookmark size={18} />
              : active.kind === 'group' ? <Users size={18} />
                : <span className="text-sm font-extrabold">{avatarInitials(title)}</span>}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-[15px] font-extrabold tracking-tight">{title}</h2>
            {active.kind === 'system' && (
              <span className="rounded-full bg-coral/15 px-2 py-0.5 text-[10px] font-extrabold text-coral">
                系统
              </span>
            )}
          </div>
          <div className="mt-0.5 truncate text-xs font-medium text-muted-foreground">
            {roomSubtitle(active, identity.account)}
          </div>
        </div>

        {status.state !== 'online' && (
          <span
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted px-2.5 py-1 text-[11px] font-bold text-muted-foreground"
            data-state={status.state}
            role="status"
          >
            <i
              className="size-1.5 rounded-full"
              style={{ background: status.state === 'blocked' ? 'var(--coral)' : 'var(--amber)' }}
              aria-hidden="true"
            />
            {STATUS_LABEL[status.state]}
          </span>
        )}

        <div className="relative flex items-center gap-0.5">
          <CallButton conversation={active} />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button ref={searchButton} variant="ghost" size="icon"
                onClick={() => { if (chatSearchOpen) closeSearch(); else setChatSearchOpen(true) }}
                aria-label="在会话中搜索" aria-pressed={chatSearchOpen}
                className={chatSearchOpen ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:text-foreground'}>
                <Search className="size-[18px]" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>搜索聊天记录</TooltipContent>
          </Tooltip>

          {status.state === 'blocked' && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" onClick={retry} aria-label="重试同步"
                  className="text-muted-foreground hover:text-foreground">
                  <RotateCcw className="size-[18px]" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>重试</TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon" onClick={refresh} aria-label="刷新会话目录"
                className="hidden text-muted-foreground hover:text-foreground sm:inline-flex">
                <RefreshCw className="size-[18px]" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>刷新</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon" onClick={() => setInfoOpen(!infoOpen)}
                aria-label="会话信息" aria-pressed={infoOpen}
                className={infoOpen ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:text-foreground'}>
                <Info className="size-[18px]" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>会话信息</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {chatSearchOpen && (
        <div
          className="flex items-center gap-2 border-t border-border bg-muted/40 px-3 py-2 sm:px-4"
          style={{ animation: 'tide-fade-in 0.18s var(--ease-spring) both' }}
        >
          <Search size={14} className="shrink-0 text-muted-foreground" />
          <Input
            autoFocus
            value={chatSearch}
            aria-label="搜索本会话已加载的消息"
            onChange={(event) => setChatSearch(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) closeSearch() }}
            placeholder="搜索消息…"
            className="h-9 border-transparent bg-card text-sm md:h-8 md:text-xs"
          />
          {chatSearch.trim() && (
            <span role="status" className="shrink-0 text-[11px] font-bold text-muted-foreground">
              {visibleMessages.length} 条匹配
            </span>
          )}
          <Button variant="ghost" size="icon-xs" onClick={closeSearch} aria-label="关闭搜索">
            <X />
          </Button>
        </div>
      )}
    </header>
  )
}
