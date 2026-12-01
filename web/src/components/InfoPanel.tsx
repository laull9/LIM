import {
  ArrowUp, Bell, Bookmark, ChevronDown, Download, FileText, Film, PenLine, Pin,
  RotateCcw, ShieldCheck, UserPlus, Users, X,
} from 'lucide-react'
import { useState } from 'react'
import { Button } from './ui/button'
import { Separator } from './ui/separator'
import { WaveStack } from './WaveDecor'
import { useChat } from '../chat/chat-context'
import { useMediaDownload, useMediaPreview } from '../chat/media'
import { avatarInitials, contactName, roomColor, roomSubtitle, roomTitle, TRUST_LABEL } from '../chat/naming'
import { explain } from '../chat/protocol'
import { formatBytes, summarizeProjected } from '../chat/rich-message'
import type { ProjectedMediaItem } from '../chat/rich-message'

type TabKey = 'members' | 'media' | 'files' | 'pins'

function MediaTile({ roomId, item, onOpen }: { roomId: string; item: ProjectedMediaItem; onOpen: () => void }) {
  const { ref, url, loading, error } = useMediaPreview(roomId, item.media)
  return (
    <button
      ref={ref}
      type="button"
      onClick={onOpen}
      className="group relative aspect-square overflow-hidden rounded-lg bg-muted text-left transition-transform active:scale-95"
      title={item.media.name}
    >
      {error ? (
        <span className="grid size-full place-items-center text-[10px] font-bold text-muted-foreground">加载失败</span>
      ) : item.kind === 'image' ? (
        url ? <img src={url} alt={item.media.name} className="size-full object-cover transition-transform duration-200 group-hover:scale-105" />
          : <span className="grid size-full place-items-center text-[10px] font-bold text-muted-foreground">{loading ? '加载…' : '图片'}</span>
      ) : (
        <div className="relative grid size-full place-items-center bg-black/80 text-white">
          {url && <img src={url} alt="" className="size-full object-cover opacity-75 transition-transform duration-200 group-hover:scale-105" />}
          <span className="absolute inset-0 grid place-items-center">
            <Film size={20} />
          </span>
        </div>
      )}
    </button>
  )
}

/** 会话信息面板：成员、共享媒体、文件与置顶消息。 */
export function InfoPanel() {
  const {
    active, identity, projected, canLoadOlder, olderBusy,
    loadOlderMessages, retry, setInfoOpen, setLightbox, togglePin,
    contacts, selectContact, setNav, startDirectChat, trust, verifyContact, rotateKeys, remarks, outgoingRequests, blockedAccounts,
  } = useChat()
  const { download, failed } = useMediaDownload(active?.conversation_id ?? '')
  const [tab, setTab] = useState<TabKey>('media')
  const [securityBusy, setSecurityBusy] = useState('')
  const [securityIssue, setSecurityIssue] = useState('')
  async function runSecurity(key: string, operation: () => Promise<void>) {
    setSecurityBusy(key)
    setSecurityIssue('')
    try {
      await operation()
    } catch (error) {
      setSecurityIssue(explain(error))
    } finally {
      setSecurityBusy('')
    }
  }
  if (!active) return null
  const id = active.conversation_id
  const title = roomTitle(active, identity.account, remarks)
  const members = active.members ?? []
  const contactSet = new Set(contacts.map((c) => c.account))
  const needsSecurityAttention = Boolean(active.rekey_required) || members.some(
    (member) => member.account !== identity.account && trust.some((entry) => entry.account === member.account && entry.state === 'changed'),
  )

  return (
    <>
      <div
        className="fixed inset-0 z-20 bg-black/45 backdrop-blur-xs lg:hidden"
        style={{ animation: 'tide-backdrop-in 0.2s var(--ease-fluid) both' }}
        onClick={() => setInfoOpen(false)}
        aria-hidden="true"
      />
      <aside
        className="fixed inset-y-0 right-0 z-30 flex w-[min(340px,92vw)] shrink-0 flex-col border-l border-border bg-card pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-2xl lg:static lg:w-[320px] lg:pt-0 lg:pb-0 lg:shadow-none"
        style={{ animation: 'tide-panel-right 0.24s var(--ease-spring) both' }}
      >
        <div className="flex h-[58px] shrink-0 items-center justify-between border-b border-border px-4 md:h-[68px]">
          <h3 className="text-sm font-extrabold">会话信息</h3>
          <Button variant="ghost" size="icon-sm" onClick={() => setInfoOpen(false)} aria-label="关闭信息面板">
            <X />
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="relative overflow-hidden">
            <WaveStack className="absolute bottom-0 left-0 h-16 w-full" />
            <div className="relative flex flex-col items-center px-5 pb-7 pt-6 text-center">
              <span
                className="grid size-[72px] place-items-center text-white shadow-md"
                style={{ background: roomColor(id, active.kind), borderRadius: active.kind === 'direct' ? 999 : 22 }}
                aria-hidden="true"
              >
                {active.kind === 'system' ? <Bell size={30} />
                  : active.kind === 'self' ? <Bookmark size={30} />
                    : active.kind === 'group' ? <Users size={30} />
                      : <span className="text-2xl font-extrabold">{avatarInitials(title)}</span>}
              </span>
              <div className="mt-3 text-base font-extrabold">{title}</div>
              <div className="mt-1 text-xs font-medium text-muted-foreground">{roomSubtitle(active, identity.account)}</div>
            </div>
          </div>

          <Separator />

          <div className="px-4 pt-3 pb-4">
            <div className="grid grid-cols-4 gap-1 rounded-xl bg-muted p-1" role="tablist">
              {([
                ['media', `媒体 ${projected.media.length || ''}`.trim()],
                ['files', `文件 ${projected.files.length || ''}`.trim()],
                ['pins', `置顶 ${projected.pinned.length || ''}`.trim()],
                ['members', `成员 ${members.length || ''}`.trim()],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={tab === key}
                  onClick={() => setTab(key)}
                  className={`rounded-lg py-1.5 text-[11px] font-bold transition-all duration-150 ${tab === key ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  {label}
                </button>
              ))}
            </div>

            {tab === 'media' && (
              <div className="mt-3" style={{ animation: 'tide-fade-in 0.16s var(--ease-spring) both' }}>
                {projected.media.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">暂无照片或视频</p>
                ) : (
                  <div className="grid grid-cols-3 gap-1.5">
                    {projected.media.slice(0, 18).map((item) => (
                      <MediaTile
                        key={`${item.seq}-${item.media.mediaId}`}
                        roomId={id}
                        item={item}
                        onOpen={() => setLightbox({
                          ...item.media,
                          roomId: id,
                          kind: item.kind,
                        })}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {tab === 'files' && (
              <div className="mt-3 space-y-1" style={{ animation: 'tide-fade-in 0.16s var(--ease-spring) both' }}>
                {projected.files.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">暂无共享文件</p>
                ) : projected.files.map((item) => (
                  <div key={`${item.seq}-${item.file.mediaId}`} className="flex items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-muted">
                    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-tide/15 text-tide">
                      <FileText size={16} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-bold">{item.file.name}</div>
                      <div className="text-[11px] text-muted-foreground">
                        {formatBytes(item.file.size)} · {item.senderName}
                      </div>
                      {failed === item.file.mediaId && <p role="alert" className="text-xs text-destructive">文件下载失败，请重试。</p>}
                    </div>
                    <Button size="icon-xs" variant="ghost" aria-label="下载文件"
                      onClick={() => void download(item.file.mediaId, item.file.name, {
                        encryption: item.file.encryption, mimeType: item.file.mime,
                      })}>
                      <Download />
                    </Button>
                  </div>
                ))}
              </div>
            )}

            {tab === 'pins' && (
              <div className="mt-3 space-y-2" style={{ animation: 'tide-fade-in 0.16s var(--ease-spring) both' }}>
                {projected.pinned.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">暂无置顶消息</p>
                ) : projected.pinned.map((msg) => (
                  <div key={msg.id} className="rounded-xl border border-border p-2.5">
                    <div className="flex items-center gap-1 text-[11px] font-extrabold text-tide">
                      <Pin size={11} /> {msg.senderName}
                    </div>
                    <div className="mt-1 line-clamp-2 text-xs">{summarizeProjected(msg)}</div>
                    {msg.seq && active.kind !== 'system' && (
                      <button
                        type="button"
                        className="mt-1.5 text-[11px] font-bold text-muted-foreground hover:text-foreground"
                        onClick={() => void togglePin(msg.seq!, false)}
                      >
                        取消置顶
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {tab === 'members' && (
              <div className="mt-3 space-y-1" style={{ animation: 'tide-fade-in 0.16s var(--ease-spring) both' }}>
                {active.profile !== 'mls' && securityIssue && <p role="alert" className="text-xs text-destructive">{securityIssue}</p>}
                {members.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">暂无成员信息</p>
                ) : members.map((member) => {
                  const isMe = member.account === identity.account
                  const isContact = contactSet.has(member.account)
                  const blocked = blockedAccounts.some((entry) => entry.account === member.account)
                  const pending = outgoingRequests.some((entry) => entry.to_account === member.account && entry.status === 'pending')
                  return (
                    <div key={member.account} className="flex items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-muted">
                      <span
                        className="grid size-8 shrink-0 place-items-center rounded-full text-[11px] font-extrabold text-white"
                        style={{ background: roomColor(member.account) }}
                      >
                        {avatarInitials(contactName(member, remarks))}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-bold">
                          {contactName(member, remarks)} {isMe && <span className="text-muted-foreground">(我)</span>}
                        </div>
                        <div className="truncate text-[11px] text-muted-foreground">@{member.username}</div>
                      </div>
                      {!isMe && (
                        <div className="flex gap-1">
                          <Button size="icon-xs" variant="ghost" disabled={blocked && !isContact}
                            aria-label={isContact ? '查看联系人' : pending ? '查看已发出的申请' : '发送好友申请'}
                            onClick={() => {
                              setInfoOpen(false)
                              setNav('contacts')
                              selectContact({ kind: isContact ? 'contact' : 'request', account: member })
                            }}>
                            <UserPlus />
                          </Button>
                          <Button size="icon-xs" variant="secondary" aria-label="发起私聊" disabled={blocked || Boolean(securityBusy)}
                            onClick={() => void runSecurity(member.account, () => startDirectChat(member.account))}>
                            <PenLine />
                          </Button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {active.profile === 'mls' && (
            <>
              <Separator />
              <details open={needsSecurityAttention} className="group px-4 py-3">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-extrabold">
                  <span className="inline-flex items-center gap-1.5">
                    <ShieldCheck size={15} className={needsSecurityAttention ? 'text-destructive' : 'text-tide'} aria-hidden="true" />
                    安全验证
                  </span>
                  <ChevronDown size={14} className="text-muted-foreground transition-transform duration-200 group-open:rotate-180" aria-hidden="true" />
                </summary>
                <div className="mt-3 space-y-2.5">
                  {active.rekey_required && (
                    <p role="status" className="text-xs text-destructive">检测到失效设备，清理后即可继续发送消息。</p>
                  )}
                  <div className="flex flex-wrap gap-1.5">
                    <Button size="sm" variant="secondary" disabled={Boolean(securityBusy)}
                      onClick={() => void runSecurity('rotate', () => rotateKeys())}>
                      {securityBusy === 'rotate' ? '正在更新…' : active.rekey_required ? '移除失效设备' : '更新安全状态'}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={Boolean(securityBusy) || Boolean(active.rekey_required)}
                      onClick={() => void runSecurity('join-device', () => rotateKeys(true))}>
                      {securityBusy === 'join-device' ? '正在同步…' : '同步我的其他设备'}
                    </Button>
                  </div>
                  {members.filter((member) => member.account !== identity.account).map((member) => {
                    const contact = trust.find((entry) => entry.account === member.account)
                    return (
                      <div key={member.account} className="space-y-1.5 rounded-xl bg-muted px-3 py-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <strong className="truncate">{contactName(member, remarks)}</strong>
                          <span className={contact?.state === 'changed' ? 'font-bold text-destructive' : 'text-muted-foreground'}>
                            {contact ? TRUST_LABEL[contact.state] : '加载中'}
                          </span>
                        </div>
                        {contact && (
                          <>
                            <code className="block select-all break-words font-mono text-[10.5px] leading-relaxed text-muted-foreground">
                              {contact.fingerprint.match(/.{1,4}/g)?.join(' ')}
                            </code>
                            {contact.state !== 'verified' && (
                              <Button size="sm" variant="ghost" disabled={Boolean(securityBusy)}
                                onClick={() => void runSecurity(member.account, () => verifyContact(member.account, contact.fingerprint))}>
                                标记为已核验
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    )
                  })}
                  {securityIssue && <p role="alert" className="text-xs text-destructive">{securityIssue}</p>}
                </div>
              </details>
            </>
          )}

          <Separator />

          <div className="space-y-1.5 p-3">
            {canLoadOlder && (
              <Button variant="secondary" className="w-full justify-start" disabled={olderBusy}
                onClick={loadOlderMessages}>
                <ArrowUp /> {olderBusy ? '加载中…' : '加载更早消息'}
              </Button>
            )}
            <Button variant="ghost" className="w-full justify-start" onClick={retry}>
              <RotateCcw /> 重新加载消息
            </Button>
          </div>
        </div>
      </aside>
    </>
  )
}
