import { ArrowLeft, Ban, ChevronRight, MessageSquare, Phone, ShieldCheck, Star, UserPlus, Users } from 'lucide-react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { useChat } from '../chat/chat-context'
import { avatarInitials, contactName, roomColor, roomTitle, TRUST_LABEL } from '../chat/naming'
import { CONTACT_TEXT_LIMITS, explain, utf8Length } from '../chat/protocol'
import type { Account, ContactEntry, ContactRequest } from '../chat/protocol'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { WaveStack } from './WaveDecor'
import styles from './ContactView.module.css'

function Avatar({ account, name, large = false }: { account: string; name: string; large?: boolean }) {
  return <span className={large ? styles.largeAvatar : styles.avatar}
    style={{ backgroundColor: roomColor(account) }} aria-hidden="true">{avatarInitials(name)}</span>
}

function ContactHeading({ account, name, action }: { account: Account; name: string; action?: ReactNode }) {
  return (
    <header className={styles.hero}>
      <WaveStack className={styles.waves} />
      <Avatar account={account.account} name={name} large />
      <div className={styles.heroName}>
        <h3>{name}</h3>
        <p>@{account.username}</p>
      </div>
      {action && <div className={styles.heroAction}>{action}</div>}
    </header>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className={styles.section}><h3>{title}</h3>{children}</section>
}

function Notice({ children }: { children: ReactNode }) {
  return <p className={styles.notice}>{children}</p>
}

function SharedGroups({ accountId }: { accountId?: string }) {
  const { rooms, roomsError, ready, identity, remarks, openRoom, refresh } = useChat()
  const groups = rooms.filter((room) => room.kind === 'group'
    && (!accountId || room.members?.some((member) => member.account === accountId)))

  return (
    <Section title={accountId ? '共同群聊' : '群聊目录'}>
      {roomsError && <div>
        <p role="alert" className="text-sm text-destructive">{roomsError}</p>
        <Button variant="link" size="sm" onClick={refresh}>重新同步群聊</Button>
      </div>}
      {!ready ? <Notice>正在读取群聊…</Notice> : !groups.length ? (
        <Notice>{accountId ? '暂无共同群聊。' : '你还没有加入群聊。'}</Notice>
      ) : groups.map((room) => (
        <button type="button" key={room.conversation_id} className={styles.rowButton}
          onClick={() => openRoom(room.conversation_id)}>
          <span className={styles.groupAvatar}><Users size={17} /></span>
          <span className={styles.rowIdentity}>
            <strong>{roomTitle(room, identity.account, remarks)}</strong>
            <small>{room.members?.length ?? 0} 位成员</small>
          </span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      ))}
    </Section>
  )
}

function ContactIdentity({ accountId }: { accountId: string }) {
  const { mls, trust, verifyContact } = useChat()
  const known = trust.find((entry) => entry.account === accountId)
  const [check, setCheck] = useState(0)
  const [result, setResult] = useState<{ check: number; issue?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')
  const current = result?.check === check ? result : null

  useEffect(() => {
    const controller = new AbortController()
    void mls.observeContact(accountId, controller.signal)
      .then(() => { if (!controller.signal.aborted) setResult({ check }) })
      .catch((error: unknown) => { if (!controller.signal.aborted) setResult({ check, issue: explain(error) }) })
    return () => controller.abort()
  }, [accountId, check, mls])

  async function verify(fingerprint: string) {
    setBusy(true)
    setIssue('')
    try {
      await verifyContact(accountId, fingerprint)
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section title="安全码">
      <div className={styles.security}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={`inline-flex items-center gap-2 text-sm font-bold ${known?.state === 'changed' ? 'text-destructive' : ''}`}>
            <ShieldCheck size={17} /> {known ? TRUST_LABEL[known.state] : current ? '暂无安全码' : '加载中…'}
          </span>
          {current && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setCheck(check + 1)}>刷新</Button>}
        </div>
        {known && <>
          <code className={styles.fingerprint}>{known.fingerprint.match(/.{1,4}/g)?.join(' ')}</code>
          {known.state !== 'verified' && <div className={styles.verify}>
            <p>可当面或通过其他方式与对方核对安全码。</p>
            <Button variant="secondary" size="sm" disabled={!current || Boolean(current.issue) || busy}
              onClick={() => void verify(known.fingerprint)}>标记为已核验</Button>
          </div>}
        </>}
        {(issue || current?.issue) && <p role="alert" className="text-xs text-destructive">{issue || current?.issue}</p>}
      </div>
    </Section>
  )
}

function ContactCard({ account }: { account: ContactEntry }) {
  const {
    updateContact, startDirectChat, startCall, callUnavailable, removeContact,
    blockContact, unblockContact, blockedAccounts, blocksAvailable, selectContact, call,
  } = useChat()
  const [draft, setDraft] = useState<{ remark?: string; group_tag?: string }>({})
  const [busy, setBusy] = useState('')
  const [issue, setIssue] = useState('')
  const [status, setStatus] = useState('')
  const [confirm, setConfirm] = useState<'block' | 'remove' | null>(null)
  const blocked = blockedAccounts.some((entry) => entry.account === account.account)
  const remark = draft.remark ?? account.remark ?? ''
  const groupTag = draft.group_tag ?? account.group_tag ?? ''
  const dirty = remark !== (account.remark ?? '') || groupTag !== (account.group_tag ?? '')
  const tooLong = utf8Length(remark.trim()) > CONTACT_TEXT_LIMITS.remark || utf8Length(groupTag.trim()) > CONTACT_TEXT_LIMITS.group_tag
  const { phase } = useSyncExternalStore(call.subscribe, call.getSnapshot)
  const unavailable = callUnavailable(account.account) || (phase !== 'idle' && phase !== 'ended' && !busy ? '已有通话正在进行。' : '')

  async function run(key: string, operation: () => Promise<void>, success = '') {
    setBusy(key)
    setIssue('')
    setStatus('')
    try {
      await operation()
      setStatus(success)
    } catch (error) {
      setIssue(error instanceof Error ? error.message : explain(error))
    } finally {
      setBusy('')
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (tooLong || !dirty || busy) return
    void run('save', async () => {
      await updateContact(account.account, {
        ...(draft.remark !== undefined ? { remark: remark.trim() } : {}),
        ...(draft.group_tag !== undefined ? { group_tag: groupTag.trim() } : {}),
      })
      setDraft({})
    }, '联系人资料已保存。')
  }

  return (
    <>
      <ContactHeading account={account} name={contactName(account)} action={
        <Button variant={account.starred ? 'secondary' : 'outline'} size="sm" aria-pressed={Boolean(account.starred)}
          disabled={Boolean(busy)} onClick={() => void run('star', () => updateContact(account.account, { starred: !account.starred }))}>
          <Star className={account.starred ? 'fill-amber text-amber' : ''} /> {account.starred ? '已加星标' : '加星标'}
        </Button>
      } />
      <Section title="联系人资料">
        <form onSubmit={save} className={styles.edit}>
          <label>备注名
            <Input value={remark} placeholder="添加备注" disabled={Boolean(busy)}
              aria-invalid={utf8Length(remark.trim()) > CONTACT_TEXT_LIMITS.remark}
              onChange={(event) => setDraft((previous) => ({ ...previous, remark: event.target.value }))} />
          </label>
          <label>分组标签
            <Input value={groupTag} placeholder="添加分组" disabled={Boolean(busy)}
              aria-invalid={utf8Length(groupTag.trim()) > CONTACT_TEXT_LIMITS.group_tag}
              onChange={(event) => setDraft((previous) => ({ ...previous, group_tag: event.target.value }))} />
          </label>
          <Button size="sm" type="submit" disabled={!dirty || tooLong || Boolean(busy)}>{busy === 'save' ? '保存中…' : '保存'}</Button>
        </form>
        {tooLong && <p role="alert" className="mt-2 text-xs text-destructive">备注或分组名称过长，请精简一些。</p>}
      </Section>
      <SharedGroups accountId={account.account} />
      <ContactIdentity accountId={account.account} />
      <div className={styles.actions}>
        <Button disabled={blocked || Boolean(busy)} onClick={() => void run('chat', () => startDirectChat(account.account))}>
          <MessageSquare /> {busy === 'chat' ? '正在打开…' : '发消息'}
        </Button>
        <Button variant="secondary" disabled={Boolean(unavailable) || Boolean(busy)}
          onClick={() => void run('call', () => startCall(account.account))}>
          <Phone /> {busy === 'call' ? '正在准备…' : '语音通话'}
        </Button>
        {blocksAvailable !== false && <Button variant="ghost" disabled={Boolean(busy)} onClick={() => {
          if (blocked) void run('unblock', () => unblockContact(account.account), '已移出黑名单。')
          else setConfirm('block')
        }}>{blocked ? '移出黑名单' : '拉黑'}</Button>}
        <Button variant="ghost" className="text-destructive" disabled={Boolean(busy)} onClick={() => setConfirm('remove')}>删除联系人</Button>
      </div>
      {unavailable && <Notice>{unavailable}</Notice>}
      {confirm && <div className={styles.confirm} role="group" aria-label={confirm === 'block' ? '确认拉黑' : '确认删除联系人'}>
        <p>{confirm === 'block' ? '拉黑将停止此联系人发起私聊和通话，并取消双方待处理的好友申请。'
          : `要从通讯录中删除 ${contactName(account)} 吗？`}</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => setConfirm(null)}>取消</Button>
          <Button size="sm" variant="destructive" disabled={Boolean(busy)} onClick={() => void run(confirm, async () => {
            if (confirm === 'block') await blockContact(account)
            else {
              await removeContact(account.account)
              selectContact(null)
            }
            setConfirm(null)
          }, confirm === 'block' ? '已加入黑名单。' : '')}>{confirm === 'block' ? '确认拉黑' : '确认删除'}</Button>
        </div>
      </div>}
      {status && <p role="status" className="px-5 text-sm text-muted-foreground">{status}</p>}
      {issue && <p role="alert" className="px-5 text-sm text-destructive">{issue}</p>}
    </>
  )
}

const REQUEST_STATUS: Record<ContactRequest['status'], string> = {
  pending: '待处理', accepted: '已同意', rejected: '已拒绝', canceled: '已取消',
}

function RequestForm({ account }: { account: Account }) {
  const { outgoingRequests, incomingRequests, requestsAvailable, sendContactRequest, selectContact } = useChat()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')
  const existing = outgoingRequests.some((request) => request.to_account === account.account && request.status === 'pending')
  const reciprocal = incomingRequests.some((request) => request.from_account === account.account && request.status === 'pending')
  const bytes = utf8Length(note.trim())
  const tooLong = bytes > CONTACT_TEXT_LIMITS.note

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (tooLong || busy || existing || requestsAvailable !== true) return
    setBusy(true)
    setIssue('')
    try {
      await sendContactRequest(account.account, note.trim() || undefined)
      selectContact({ kind: 'requests' })
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <ContactHeading account={account} name={contactName(account)} />
      <Section title="发送好友申请">
        {requestsAvailable === false ? <Notice>当前服务版本尚未提供好友申请。</Notice>
          : existing ? <div><Notice>好友申请已发送，等待对方处理。</Notice>
            <Button size="sm" variant="secondary" onClick={() => selectContact({ kind: 'requests' })}>查看好友申请</Button>
          </div> : <form className="space-y-3" onSubmit={(event) => void submit(event)}>
            {reciprocal && <Notice>对方已向你发出申请。发送后，你们会互相添加为联系人。</Notice>}
            <label className="block text-sm font-semibold">验证附言（选填）
              <textarea className={styles.note} rows={3} value={note} disabled={busy} aria-invalid={tooLong}
                placeholder="介绍一下自己" onChange={(event) => setNote(event.target.value)} />
            </label>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className={`text-xs ${tooLong ? 'text-destructive' : 'text-muted-foreground'}`}>
                {tooLong ? '附言过长，请精简一些' : note.trim() ? `${note.trim().length} 字` : ''}
              </span>
              <Button type="submit" disabled={busy || tooLong || requestsAvailable !== true}>
                <UserPlus /> {busy ? '正在发送…' : '发送申请'}
              </Button>
            </div>
            {issue && <p role="alert" className="text-sm text-destructive">{issue}</p>}
          </form>}
      </Section>
    </>
  )
}

function Requests() {
  const { incomingRequests, outgoingRequests, respondContactRequest, requestsAvailable, contactsError, remarks } = useChat()
  const [busy, setBusy] = useState('')
  const [issue, setIssue] = useState('')

  async function respond(id: string, action: 'accept' | 'reject') {
    setBusy(id)
    setIssue('')
    try {
      await respondContactRequest(id, action)
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setBusy('')
    }
  }

  if (requestsAvailable === false) return <Notice>当前服务版本尚未提供好友申请。</Notice>
  if (requestsAvailable === undefined) return <Notice>{contactsError || '正在读取好友申请…'}</Notice>

  return (
    <>
      {([[true, '收到的申请', incomingRequests], [false, '发出的申请', outgoingRequests]] as const)
        .map(([incoming, title, list]) => (
          <Section title={title} key={title}>
            {!list.length && <Notice>{incoming ? '暂无收到的申请。' : '暂无发出的申请。'}</Notice>}
            {[...list].sort((a, b) =>
              Number(b.status === 'pending') - Number(a.status === 'pending') || b.updated_at - a.updated_at).map((request) => {
              const account = incoming ? { account: request.from_account, username: request.from_username, display_name: request.from_display_name }
                : { account: request.to_account, username: request.to_username, display_name: request.to_display_name }
              const name = contactName(account, remarks)
              return (
                <div className={styles.row} key={request.request_id}>
                  <Avatar account={account.account} name={name} />
                  <div className={styles.rowIdentity}>
                    <strong>{name}</strong>
                    <small>@{account.username}</small>
                    {request.note && <p className={styles.requestNote}>{request.note}</p>}
                  </div>
                  {incoming && request.status === 'pending' ? (
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="secondary" aria-label={`拒绝 ${name} 的申请`} disabled={Boolean(busy)}
                        onClick={() => void respond(request.request_id, 'reject')}>拒绝</Button>
                      <Button size="sm" aria-label={`同意 ${name} 的申请`} disabled={Boolean(busy)}
                        onClick={() => void respond(request.request_id, 'accept')}>同意</Button>
                    </div>
                  ) : <span className={styles.requestState}>{REQUEST_STATUS[request.status]}</span>}
                </div>
              )
            })}
          </Section>
        ))}
      {issue && <p role="alert" className="px-5 text-sm text-destructive">{issue}</p>}
    </>
  )
}

function Blocks() {
  const { blockedAccounts, blocksAvailable, contactsError, unblockContact, remarks } = useChat()
  const [busy, setBusy] = useState('')
  const [issue, setIssue] = useState('')

  async function unblock(id: string) {
    setBusy(id)
    setIssue('')
    try {
      await unblockContact(id)
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setBusy('')
    }
  }

  return (
    <Section title="已拉黑的账号">
      {blocksAvailable !== true
        ? <Notice>{blocksAvailable === false ? '当前服务版本尚未提供黑名单。' : contactsError || '正在读取黑名单…'}</Notice>
        : !blockedAccounts.length ? <Notice>黑名单为空。</Notice> : blockedAccounts.map((account) => {
          const name = contactName(account, remarks)
          return (
            <div className={styles.row} key={account.account}>
              <Avatar account={account.account} name={name} />
              <div className={styles.rowIdentity}><strong>{name}</strong><small>@{account.username}</small></div>
              <Button variant="secondary" size="sm" disabled={Boolean(busy)} aria-label={`将 ${name} 移出黑名单`}
                onClick={() => void unblock(account.account)}><Ban /> 移出黑名单</Button>
            </div>
          )
        })}
      {issue && <p role="alert" className="text-sm text-destructive">{issue}</p>}
    </Section>
  )
}

export function ContactView() {
  const { contactSelection: selection, selectContact, contacts, setWorkspace } = useChat()
  const account = selection && 'account' in selection ? selection.account : null
  const contact = account && contacts.find((entry) => entry.account === account.account)
  const title = selection?.kind === 'requests' ? '好友申请' : selection?.kind === 'groups' ? '我的群聊'
    : selection?.kind === 'blocks' ? '黑名单' : contact ? '联系人名片' : '联系人'

  return (
    <div className={styles.view}>
      <header className={styles.toolbar}>
        {selection && <Button size="icon-sm" variant="ghost" className="md:hidden"
          aria-label="返回通讯录" onClick={() => selectContact(null)}><ArrowLeft /></Button>}
        <h2>{title}</h2>
        {selection?.kind === 'groups' && <Button size="sm" variant="secondary" className="ml-auto md:hidden"
          onClick={() => setWorkspace('group')}><Users />创建群聊</Button>}
        {selection?.kind === 'requests' && <Button size="sm" variant="secondary" className="ml-auto md:hidden"
          onClick={() => setWorkspace('add-friend')}><UserPlus />加好友</Button>}
      </header>
      <div className={styles.body}>
        {selection?.kind === 'requests' ? <Requests />
          : selection?.kind === 'groups' ? <SharedGroups />
            : selection?.kind === 'blocks' ? <Blocks />
              : contact ? <ContactCard account={contact} key={contact.account} />
                : account && selection?.kind === 'request' ? <RequestForm account={account} key={account.account} />
                  : <div className={styles.empty}><Users size={26} /><p>{account ? '此账号已从联系人中移除。' : '在左侧选择联系人或查看好友申请。'}</p></div>}
      </div>
    </div>
  )
}
