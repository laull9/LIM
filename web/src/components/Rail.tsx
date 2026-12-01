import { LogOut, MessageSquare, Monitor, Moon, RefreshCw, Settings, Sun, Users } from 'lucide-react'
import styles from './Rail.module.css'
import { WaveMark } from './WaveDecor'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from './ui/dropdown-menu'
import { useChat } from '../chat/chat-context'
import type { NavKey } from '../chat/chat-context'
import { useTheme } from '../theme'
import { accountLabel, avatarInitials } from '../chat/naming'

const NAV: { key: NavKey; label: string; icon: typeof MessageSquare }[] = [
  { key: 'chats', label: '会话', icon: MessageSquare },
  { key: 'contacts', label: '联系人', icon: Users },
  { key: 'settings', label: '设置', icon: Settings },
]

/** 主导航栏：桌面端为左侧导轨，移动端切换为底部导航栏。 */
export function Rail() {
  const {
    identity, unread, incomingRequests, nav, setNav, refresh, status, setWorkspace, logout,
  } = useChat()
  const { theme, toggle } = useTheme()
  const unreadCount = Object.values(unread).reduce((sum, count) => sum + count, 0)
  const pendingCount = incomingRequests.filter((request) => request.status === 'pending').length

  return (
    <aside className={styles.rail}>
      <div className={`${styles.tide} ${styles.tideBack}`}>
        <svg viewBox="0 0 400 160" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 70 C 60 30, 120 30, 180 70 S 300 110, 400 70 V160 H0 Z" fill="var(--tide)" />
        </svg>
      </div>
      <div className={`${styles.tide} ${styles.tideFront}`}>
        <svg viewBox="0 0 400 160" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 80 C 70 45, 130 45, 200 80 S 330 115, 400 80 V160 H0 Z" fill="var(--tide-2)" />
        </svg>
      </div>

      <span className={styles.brandMark}>
        <WaveMark size={38} />
      </span>

      <nav className={styles.nav} aria-label="主导航">
        {NAV.map(({ key, label, icon: Icon }) => {
          const active = nav === key
          const pending = key === 'contacts' ? pendingCount : 0
          const count = key === 'chats' ? unreadCount : pending
          return (
            <Tooltip key={key}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className={styles.navBtn}
                  data-active={active}
                  aria-label={pending ? `${label}，${pending} 条待处理好友申请` : count ? `${label}，${count} 条未读消息` : label}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setNav(key)}
                >
                  <span className={styles.navIcon}>
                    <Icon size={21} strokeWidth={active ? 2.3 : 2} aria-hidden="true" />
                    {count > 0 && (
                      <span className={styles.count} data-pending={key === 'contacts' ? pending > 0 : undefined}>{count > 99 ? '99+' : count}</span>
                    )}
                  </span>
                  <span className={styles.navLabel}>{label}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">{label}</TooltipContent>
            </Tooltip>
          )
        })}
      </nav>

      <div className={styles.bottom}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className={styles.themeBtn} onClick={toggle}
              aria-label={theme === 'light' ? '切换到深色模式' : '切换到浅色模式'}>
              {theme === 'light' ? <Moon size={19} aria-hidden="true" /> : <Sun size={19} aria-hidden="true" />}
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">{theme === 'light' ? '深色模式' : '浅色模式'}</TooltipContent>
        </Tooltip>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className={styles.avatarBtn} aria-label="账号与设备">
              {avatarInitials(identity.display_name || identity.username || identity.device)}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="end" className="w-56">
            <DropdownMenuLabel className="normal-case tracking-normal text-foreground">
              <span className="block truncate text-sm font-extrabold">{accountLabel(identity)}</span>
              {identity.username && (
                <span className="block truncate text-xs font-semibold text-muted-foreground">@{identity.username}</span>
              )}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled>
              <span className={`size-2 rounded-full ${status.state === 'online' ? 'bg-kelp' : 'bg-amber'}`} />
              {status.state === 'online' ? '在线' : status.state === 'blocked' ? '同步暂停' : '离线'}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={refresh}>
              <RefreshCw /> 刷新
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setWorkspace('devices')}>
              <Monitor /> 账号与设备
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem danger onSelect={() => void logout()}>
              <LogOut /> 退出登录
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </aside>
  )
}
