import {
  ArrowRight, Cable, Download, Eye, EyeOff, Fingerprint, Loader2, LogIn, Monitor,
  TriangleAlert, X,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Button } from './components/ui/button'
import { Input } from './components/ui/input'
import { HistorySearch } from './components/HistorySearch'
import { GithubReturn } from './components/GithubReturn'
import { DeviceEnrollment } from './components/DeviceEnrollment'
import { LoginMethods } from './components/LoginMethods'
import { githubCallback, startGithub } from './chat/github'
import { CallOverlay } from './components/CallOverlay'
import { ContactView } from './components/ContactView'
import { ChatHeader } from './components/ChatHeader'
import { Composer } from './components/Composer'
import { InfoPanel } from './components/InfoPanel'
import { MessageList } from './components/MessageList'
import { Rail } from './components/Rail'
import { Sidebar } from './components/Sidebar'
import { WaveLine, WaveMark, WaveStack } from './components/WaveDecor'
import { contactName } from './chat/naming'
import { useAccountSearch } from './chat/contacts'
import { ChatProvider } from './chat/store'
import { useChat } from './chat/chat-context'
import { useMediaDownload, useMediaUrl } from './chat/media'
import { openVideoStream } from './chat/video-stream'
import {
  AUTH_STORAGE_KEY, clearSavedAuth, connectAccount, identityFromAuth, loadSavedAuth, rememberAccountDevice,
  rotateAuth, saveAuth, validEmail,
} from './chat/auth'
import { LimClient, LimError, explain, providers, sessionEnded, utf8Length, uuid } from './chat/protocol'
import type { Account, AuthResult, Device, Identity, PasskeyOperation, Providers } from './chat/protocol'
import { canUsePasskey, connectPasskey } from './chat/passkey'
import { clearCachedChats } from './chat/storage'
import styles from './App.module.css'

interface Session {
  client: LimClient
  identity: Identity
  auth: AuthResult | null
  kind: 'account' | 'device'
}

const CLEAR_DEVICE_KEY = 'lim.pending-device-cleanup'
type CacheOwner = Pick<Identity, 'account' | 'device'>
const cacheLock = (device: string) => `lim-device-cache/${device}`

function pendingCleanup(): CacheOwner | null {
  try {
    const target = JSON.parse(sessionStorage.getItem(CLEAR_DEVICE_KEY) ?? 'null')
    return uuid.safeParse(target?.account).success && uuid.safeParse(target?.device).success ? target : null
  } catch {
    return null
  }
}

/* ───────────────── 入口 ───────────────── */

function Connect({ issue, enterAccount, enterDevice }: {
  issue: string
  enterAccount: (auth: AuthResult) => void
  enterDevice: (token: string, identity: Identity) => void
}) {
  const [available, setAvailable] = useState<Providers>()
  const [usernameOnly, setUsernameOnly] = useState(false)
  const [discoveryFailed, setDiscoveryFailed] = useState(false)
  const [discoveryTry, setDiscoveryTry] = useState(0)
  const [panel, setPanel] = useState<PasskeyOperation | 'device'>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState<PasskeyOperation | 'github'>()
  const request = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void providers(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setAvailable(result)
      setUsernameOnly(!result.email)
      setDiscoveryFailed(false)
    }).catch((caught: unknown) => {
      if (controller.signal.aborted) return
      const legacy = caught instanceof LimError && caught.kind === 'unsupported_rpc'
      setUsernameOnly(legacy)
      setDiscoveryFailed(!legacy)
    })
    return () => controller.abort()
  }, [discoveryTry])
  useEffect(() => () => request.current?.abort(), [])

  const passkeyOrigin = available?.passkey_origin === window.location.origin
  const passkeyLogin = passkeyOrigin && canUsePasskey('login')
  const passkeySignup = passkeyOrigin && canUsePasskey('register')

  function openPanel(purpose: PasskeyOperation | 'device') {
    setError('')
    setPanel(purpose)
  }

  async function submitPasskey(operation: PasskeyOperation) {
    if (pending || request.current) return
    const controller = new AbortController()
    request.current = controller
    setPending(operation)
    setError('')
    try {
      const auth = await connectPasskey(operation, controller.signal)
      if (!controller.signal.aborted) enterAccount(auth)
    } catch (caught) {
      if (controller.signal.aborted) return
      if (caught instanceof DOMException && caught.name === 'NotAllowedError') {
        setError('设备验证未完成。可以重试，或使用密码。')
      } else if (caught instanceof LimError && caught.kind === 'unauthenticated') {
        setError('无法验证这把通行密钥。请重试，或使用密码。')
      } else {
        setError(explain(caught))
      }
    } finally {
      request.current = null
      if (!controller.signal.aborted) setPending(undefined)
    }
  }

  async function submitGithub() {
    if (!available?.github || pending) return
    setPending('github')
    setError('')
    try {
      await startGithub(available.github)
    } catch (caught) {
      setError(explain(caught))
      setPending(undefined)
    }
  }

  return (
    <main className={styles.entry}>
      <section className={styles.entryAside}>
        <span className={styles.brand}>
          <WaveMark size={40} />
          <span>
            <strong>LIM</strong>
            <small>潮汐同步的本地即时消息</small>
          </span>
        </span>

        <div className={styles.claim}>
          <WaveLine className="mb-6 w-24 text-tide" />
          <h1>找到朋友，<br />继续聊天。</h1>
          <p>使用同一账号，可以在电脑和手机之间继续阅读。加密会话会提示你授权新设备。</p>
        </div>

        <div className={styles.caption}>
          <Cable size={16} aria-hidden="true" /> 连接当前 LIM 服务
        </div>
        <WaveStack className={styles.waves} />
      </section>

      <div className={styles.entryContent}>
        <section className={styles.login} aria-labelledby="connect-title">
          <header className={styles.entryHeading}>
            <div className={styles.loginIcon}>
              <LogIn size={24} aria-hidden="true" />
            </div>
            <h2 id="connect-title">登录 LIM</h2>
            <div className={styles.entryFeedback}>
              {pending && pending !== 'github' && <span role="status" className="sr-only">请在系统窗口确认设备解锁</span>}
              {error || issue ? <EntryError>{error || issue}</EntryError>
                : <p className={styles.entryHint}>{passkeyLogin ? '用指纹、人脸或设备 PIN 确认。' : '登录或创建账号，开始聊天。'}</p>}
            </div>
          </header>

          <div className={styles.entryActions}>
            <Button type="button" size="lg" disabled={Boolean(pending)} className="justify-between"
              onClick={() => passkeyLogin ? void submitPasskey('login') : openPanel('login')}>
              {pending === 'login' ? <>等待设备确认… <Loader2 aria-hidden="true" className="animate-spin" /></>
                : passkeyLogin ? <>用设备解锁登录 <Fingerprint aria-hidden="true" /></>
                  : <>用密码登录 <ArrowRight aria-hidden="true" /></>}
            </Button>
            <Button type="button" size="lg" variant="outline" disabled={Boolean(pending)} className="justify-between"
              onClick={() => passkeySignup ? void submitPasskey('register') : openPanel('register')}>
              {pending === 'register' ? <>等待设备确认… <Loader2 aria-hidden="true" className="animate-spin" /></>
                : <>{passkeySignup ? '用设备解锁创建账号' : '用密码创建账号'} <ArrowRight aria-hidden="true" /></>}
            </Button>
          </div>

          <div className={styles.entryAlternatives}>
            {passkeyLogin && <Button type="button" variant="link" size="sm" disabled={Boolean(pending)}
              onClick={() => openPanel('login')}>用密码登录</Button>}
            {passkeySignup && <Button type="button" variant="link" size="sm" disabled={Boolean(pending)}
              onClick={() => openPanel('register')}>用密码创建账号</Button>}
            {available?.github && <Button type="button" variant="link" size="sm" disabled={Boolean(pending)}
              onClick={() => void submitGithub()}>使用 GitHub 登录</Button>}
            {discoveryFailed && <Button type="button" variant="link" size="sm" disabled={Boolean(pending)}
              onClick={() => setDiscoveryTry((old) => old + 1)}>重试加载登录方式</Button>}
          </div>

          <footer className={styles.entryFooter}>
            <Button type="button" variant="ghost" size="sm" disabled={Boolean(pending)}
              onClick={() => openPanel('device')}>连接受控设备</Button>
          </footer>
        </section>
      </div>

      {panel === 'device' ? <ManagedDeviceEntry enter={enterDevice} close={() => setPanel(undefined)} />
        : panel && <PasswordEntry mode={panel} usernameOnly={usernameOnly} emailAvailable={Boolean(available?.email)}
          enter={enterAccount} close={() => setPanel(undefined)} />}
    </main>
  )
}

function EntryError({ id, children }: { id?: string; children: ReactNode }) {
  return <p role="alert" id={id} className={styles.entryError}>
    <TriangleAlert size={14} aria-hidden="true" /> <span>{children}</span>
  </p>
}

function PasswordEntry({ mode, usernameOnly, emailAvailable, enter, close }: {
  mode: PasskeyOperation
  usernameOnly: boolean
  emailAvailable: boolean
  enter: (auth: AuthResult) => void
  close: () => void
}) {
  const [visible, setVisible] = useState(false)
  const [error, setError] = useState('')
  const [invalidField, setInvalidField] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)
  const registration = mode === 'register'
  const loginLabel = usernameOnly ? '用户名' : '用户名或邮箱'

  useEffect(() => () => request.current?.abort(), [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (request.current) return
    const form = event.currentTarget
    const fields = new FormData(form)
    const value = (key: string) => String(fields.get(key) ?? '')
    const name = value('username').trim()
    const email = value('email').trim()
    const password = value('password')
    const display = registration ? value('display-name').trim() || name : undefined
    function invalid(field: string, message: string) {
      setInvalidField(field)
      setError(message)
      form.querySelector<HTMLInputElement>(`#${field}`)?.focus()
    }
    if (!registration && name.includes('@') && usernameOnly) {
      invalid('username', '此服务使用用户名登录，请填写你的 LIM 用户名。')
      return
    }
    if (!registration && name.includes('@') ? !validEmail(name) : !/^[A-Za-z0-9_]{3,24}$/.test(name)) {
      invalid('username', registration ? '用户名需要 3–24 个英文字母、数字或下划线。' : `请填写有效的${loginLabel}。`)
      return
    }
    if (registration && email && !validEmail(email)) {
      invalid('register-email', '请填写完整的邮箱地址，或留空。')
      return
    }
    const passwordBytes = utf8Length(password)
    if (passwordBytes < 8 || passwordBytes > 128) {
      invalid('password', '密码需要 8–128 个 UTF-8 字节，一个汉字通常占 3 个字节。')
      return
    }
    if (display && utf8Length(display) > 48) {
      invalid('display-name', '昵称最多 48 个 UTF-8 字节，约 16 个汉字。')
      return
    }
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    setInvalidField('')
    try {
      const auth = await connectAccount(name, password, display, controller.signal, email || undefined)
      if (!controller.signal.aborted) enter(auth)
    } catch (caught) {
      if (!controller.signal.aborted) setError(!registration && caught instanceof LimError && caught.kind === 'unauthenticated'
        ? `登录失败，请核对密码和${loginLabel}。` : explain(caught))
    } finally {
      request.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  function fieldError(field: string) {
    const invalid = Boolean(error) && invalidField === field
    return { 'aria-invalid': invalid, 'aria-describedby': invalid ? 'password-entry-error' : undefined }
  }

  return <Panel title={registration ? '用密码创建账号' : '用密码登录'} close={close}>
    <form className={styles.entryForm} onSubmit={submit} onChange={() => setError('')} noValidate>
      <label htmlFor="username">{registration ? '用户名' : loginLabel}</label>
      <Input id="username" name="username" autoComplete="username" autoCapitalize="off" spellCheck={false}
        placeholder={registration ? '3–24 位字母、数字或下划线' : `输入${loginLabel}`} {...fieldError('username')} />
      {registration && <>
        {emailAvailable && <>
          <label htmlFor="register-email">登录邮箱（选填）</label>
          <Input id="register-email" name="email" type="email" autoComplete="email" placeholder="name@example.com"
            {...fieldError('register-email')} />
        </>}
        <label htmlFor="display-name">昵称</label>
        <Input id="display-name" name="display-name" autoComplete="nickname" placeholder="选填，留空使用用户名"
          {...fieldError('display-name')} />
      </>}
      <label htmlFor="password">密码</label>
      <div className={styles.token}>
        <Input id="password" name="password" autoComplete={registration ? 'new-password' : 'current-password'}
          placeholder={registration ? '8–128 个 UTF-8 字节' : '输入密码'} type={visible ? 'text' : 'password'}
          {...fieldError('password')} />
        <Button type="button" variant="ghost" size="icon" aria-label={visible ? '隐藏密码' : '显示密码'}
          aria-pressed={visible} onClick={() => setVisible(!visible)}>
          {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        </Button>
      </div>
      {error && <EntryError id="password-entry-error">{error}</EntryError>}
      <Button type="submit" size="lg" disabled={busy} className="mt-1 w-full justify-between">
        {busy ? <>正在连接… <Loader2 aria-hidden="true" className="animate-spin" /></>
          : <>{registration ? '创建并进入' : '进入会话'} <ArrowRight aria-hidden="true" /></>}
      </Button>
    </form>
  </Panel>
}

function ManagedDeviceEntry({ enter, close }: {
  enter: (token: string, identity: Identity) => void
  close: () => void
}) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [showPaste, setShowPaste] = useState(false)
  const request = useRef<AbortController | null>(null)
  const pasteField = useRef<HTMLInputElement>(null)

  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => { if (showPaste) pasteField.current?.focus() }, [showPaste])

  async function connect(readToken: () => Promise<string>) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      let token
      try {
        token = (await readToken()).trim()
      } catch {
        if (!controller.signal.aborted) {
          setShowPaste(true)
          setError('浏览器无法读取剪贴板，请在下方粘贴令牌。')
        }
        return
      }
      if (controller.signal.aborted) return
      if (!/^[0-9a-f]{64}$/.test(token)) {
        setShowPaste(true)
        setError('请复制管理员发给你的 64 位令牌后重试。')
        return
      }
      const identity = await new LimClient(token).identify(controller.signal)
      if (!controller.signal.aborted) enter(token, identity)
    } catch (caught) {
      if (!controller.signal.aborted) setError(explain(caught))
    } finally {
      request.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return <Panel title="连接受控设备" close={close}>
    <div className={styles.entryForm} onPaste={(event) => {
      event.preventDefault()
      const text = event.clipboardData.getData('text/plain')
      void connect(async () => text)
    }}>
      <p className="text-sm text-muted-foreground">复制管理员发给你的令牌，粘贴后自动连接。</p>
      <Button type="button" size="lg" disabled={busy} className="justify-between"
        onClick={() => void connect(() => navigator.clipboard.readText())}>
        {busy ? <>正在连接… <Loader2 aria-hidden="true" className="animate-spin" /></>
          : <>从剪贴板连接 <ArrowRight aria-hidden="true" /></>}
      </Button>
      {showPaste && <>
        <label htmlFor="managed-token">粘贴管理员令牌</label>
        <Input ref={pasteField} id="managed-token" type="password" autoComplete="off" spellCheck={false}
          value="" onChange={(event) => {
            const text = event.target.value
            if (text.trim().length >= 64) void connect(async () => text)
          }} aria-describedby={error ? 'managed-entry-error' : undefined} />
      </>}
      {error && <EntryError id="managed-entry-error">{error}</EntryError>}
    </div>
  </Panel>
}

/* ───────────────── 账号工作区弹层 ───────────────── */

function Panel({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return (
    <dialog ref={dialog} aria-label={title} onCancel={(event) => { event.preventDefault(); close() }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none items-center justify-center bg-transparent p-4 open:flex backdrop:bg-black/45 backdrop:backdrop-blur-sm"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}>
      <section
        className="max-h-[min(80dvh,680px)] w-full max-w-lg overflow-y-auto rounded-3xl border border-border bg-card p-5 text-foreground shadow-2xl">
        <header className="mb-4 flex items-center justify-between gap-4">
          <h2 className="text-lg font-extrabold tracking-tight">{title}</h2>
          <Button variant="ghost" size="icon" onClick={close} aria-label="关闭"><X /></Button>
        </header>
        {children}
      </section>
    </dialog>
  )
}

function NewChatPanel({ mode, close }: { mode: 'new' | 'group' | 'add-friend'; close: () => void }) {
  const { client, identity, contacts, remarks, createChat, selectContact, setNav, blockedAccounts, outgoingRequests } = useChat()
  const group = mode === 'group'
  const findingFriend = mode === 'add-friend'
  const heading = group ? '创建群聊' : findingFriend ? '加好友' : '发起私聊'
  const [query, setQuery] = useState('')
  const { normalized, result, retrySearch } = useAccountSearch(client, identity.generation, query)
  const [selected, setSelected] = useState<Account[]>([])
  const [title, setTitle] = useState('')
  const [profile, setProfile] = useState<'mls' | 'host'>('mls')
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')

  const visibleUsers = normalized ? result?.users.filter((user) => user.account !== identity.account) ?? [] : findingFriend ? [] : contacts

  function toggle(user: Account) {
    if (findingFriend) {
      setNav('contacts')
      selectContact(blockedAccounts.some((entry) => entry.account === user.account) ? { kind: 'blocks' }
        : { kind: contacts.some((entry) => entry.account === user.account) ? 'contact' : 'request', account: user })
      close()
      return
    }
    if (!group) { setSelected((current) => current[0]?.account === user.account ? [] : [user]); return }
    setSelected((current) => current.some((entry) => entry.account === user.account)
      ? current.filter((entry) => entry.account !== user.account)
      : [...current, user])
  }

  async function create() {
    if (busy || selected.length < (group ? 2 : 1)) return
    if (group && (!title.trim() || utf8Length(title.trim()) > 64)) {
      setIssue('请填写群名称，最多 64 个 UTF-8 字节，约 21 个汉字。')
      return
    }
    setBusy(true)
    setIssue('')
    try {
      await createChat(selected.map((user) => user.account), group ? title.trim() : undefined, profile)
      close()
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel title={heading} close={close}>
      {group && <div className="mb-3 grid gap-1.5">
        <label htmlFor="group-title" className="text-xs font-bold">群名称</label>
        <Input id="group-title" autoFocus placeholder="为群聊取个名字" value={title} onChange={(event) => setTitle(event.target.value)} />
        <p className="text-xs text-muted-foreground">选择 2 至 255 位成员，已选 {selected.length} 位。</p>
      </div>}
      <label htmlFor="people-search" className="text-xs font-bold">按用户名或昵称找人</label>
      <Input id="people-search" value={query} autoFocus={!group} placeholder="输入用户名或昵称搜索…"
        onChange={(event) => setQuery(event.target.value)} className="mt-1.5" />
      <div className="mt-3 max-h-56 overflow-y-auto rounded-xl border border-border">
        {normalized && !result ? (
          <p role="status" className="p-4 text-center text-xs text-muted-foreground">正在搜索…</p>
        ) : normalized && result?.issue ? (
          <div role="alert" className="p-3 text-xs text-destructive">{result.issue}
            <Button variant="link" size="sm" onClick={retrySearch}>重试搜索</Button>
          </div>
        ) : visibleUsers.length === 0 ? (
          <p className="p-4 text-center text-xs text-muted-foreground">
            {normalized ? '没有匹配的用户。' : findingFriend ? '输入朋友的用户名或昵称，选择账号后可以填写申请附言。'
              : group ? '暂无联系人，输入用户名或昵称即可选择群成员。' : '暂无联系人，输入用户名或昵称即可发起私聊。'}
          </p>
        ) : visibleUsers.map((user) => {
          const chosen = selected.some((entry) => entry.account === user.account)
          const blocked = blockedAccounts.some((entry) => entry.account === user.account)
          const disabled = busy || (group && selected.length >= 255 && !chosen) || (mode === 'new' && blocked)
          return (
          <button key={user.account} disabled={disabled} type="button" aria-pressed={findingFriend ? undefined : chosen} onClick={() => toggle(user)}
            className="flex w-full items-center justify-between gap-3 border-b border-border px-3 py-2.5 text-left last:border-b-0 hover:bg-accent">
            <span className="min-w-0">
              <strong className="block truncate text-sm">{contactName(user, remarks)}</strong>
              <small className="block truncate text-xs text-muted-foreground">@{user.username}</small>
            </span>
            {findingFriend || (blocked && !group) ? <small className="text-muted-foreground">{
              blocked ? '已拉黑'
                : contacts.some((entry) => entry.account === user.account) ? '已是好友'
                  : outgoingRequests.some((entry) => entry.to_account === user.account && entry.status === 'pending') ? '已申请' : '加好友'
            }</small> : <span className={`grid size-5 place-items-center rounded-full border ${chosen ? 'border-tide bg-tide text-white' : 'border-border'}`}>
              {chosen ? '✓' : ''}
            </span>}
          </button>
          )
        })}
      </div>
      {selected.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {selected.map((user) => (
            <button key={user.account} type="button" onClick={() => toggle(user)}
              className="rounded-full bg-accent px-2.5 py-1 text-xs font-bold">
              {contactName(user, remarks)} ×
            </button>
          ))}
        </div>
      )}
      {!findingFriend && <>
      <fieldset className="mt-4 grid gap-1.5" disabled={busy}>
        <legend className="mb-1.5 text-xs font-bold">会话模式</legend>
        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border px-3 py-2 text-xs">
          <input type="radio" name="chat-profile" checked={profile === 'mls'}
            onChange={() => setProfile('mls')} className="mt-0.5 accent-tide" />
          <span><strong className="block">端到端加密 (MLS)</strong>正文由获授权的成员设备解密。</span>
        </label>
        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border px-3 py-2 text-xs">
          <input type="radio" name="chat-profile" checked={profile === 'host'}
            onChange={() => setProfile('host')} className="mt-0.5 accent-tide" />
          <span><strong className="block">宿主可读 (Host)</strong>服务端可读取正文与附件。</span>
        </label>
      </fieldset>
      {issue && <p role="alert" className="mt-3 text-xs font-bold text-destructive">{issue}</p>}
      <Button type="button" className="mt-4 w-full justify-between" disabled={busy || selected.length < (group ? 2 : 1) || (group && !title.trim())}
        onClick={() => void create()}>
        {busy ? <><Loader2 className="animate-spin" /> 正在创建…</> : <>{group ? '创建群聊' : '开始私聊'} <ArrowRight /></>}
      </Button>
      </>}
    </Panel>
  )
}

function DevicesPanel({ close, enroll }: { close: () => void; enroll: boolean }) {
  const [section, setSection] = useState<'devices' | 'logins' | 'enroll'>(enroll ? 'enroll' : 'devices')
  const { client, identity, logout, refresh } = useChat()
  const [devices, setDevices] = useState<Device[] | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [revoke, setRevoke] = useState<Device | null>(null)
  const [busy, setBusy] = useState('')
  const [issue, setIssue] = useState('')

  const load = useCallback(async (signal: AbortSignal) => {
    try {
      const result = await client.listDevices(identity.generation, signal)
      if (!signal.aborted) { setDevices(result.devices); setIssue('') }
    } catch (error) {
      if (!signal.aborted) setIssue(explain(error))
    }
  }, [client, identity.generation])

  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => void load(controller.signal), 0)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [load])

  async function remove(device: Device) {
    setBusy(device.device_id)
    setIssue('')
    try {
      await client.removeDevice(identity.generation, device.device_id, new AbortController().signal)
      setRevoke(null)
      if (device.device_id === identity.device) {
        await logout()
        close()
      } else {
        await load(new AbortController().signal)
        refresh()
      }
    } catch (error) {
      setIssue(explain(error))
    } finally {
      setBusy('')
    }
  }

  async function logoutAndClear() {
    setBusy('clear')
    try {
      sessionStorage.setItem(CLEAR_DEVICE_KEY, JSON.stringify({ account: identity.account, device: identity.device }))
      await logout()
      // Start cleanup in a fresh document, after all old sync and crypto writers have stopped.
      window.location.replace('/')
    } catch {
      setIssue('无法开始清理，请检查浏览器存储权限后重试。')
    } finally {
      setBusy('')
    }
  }

  return (
    <Panel title="账号与设备" close={close}>
      <div className="rounded-2xl bg-muted p-3 text-sm">
        <strong className="block font-extrabold">{identity.display_name || (identity.username ? `@${identity.username}` : '受控设备')}</strong>
        <span className="mt-0.5 block break-all font-mono text-[10px] text-muted-foreground">{identity.account}</span>
      </div>
      <nav aria-label="账号设置" className="mt-3 flex flex-wrap gap-1">
        <Button size="sm" variant={section === 'devices' ? 'default' : 'secondary'} aria-pressed={section === 'devices'} onClick={() => setSection('devices')}>设备管理</Button>
        {identity.username && <Button size="sm" variant={section === 'logins' ? 'default' : 'secondary'} aria-pressed={section === 'logins'} onClick={() => setSection('logins')}>登录方式</Button>}
        <Button size="sm" variant={section === 'enroll' ? 'default' : 'secondary'} aria-pressed={section === 'enroll'} onClick={() => setSection('enroll')}>加密授权</Button>
      </nav>
      {section === 'logins' ? <LoginMethods /> : section === 'enroll' ? <DeviceEnrollment devices={devices ?? []} refreshDevices={load} /> : <>
      <div className="mt-3 max-h-72 overflow-y-auto rounded-xl border border-border">
        {devices === null ? (
          <p role="status" className="p-4 text-center text-xs text-muted-foreground">
            {issue ? '设备列表未加载。' : '正在加载设备…'}
          </p>
        ) : devices.length === 0 ? (
          <p className="p-4 text-center text-xs text-muted-foreground">暂无设备记录。</p>
        ) : devices.map((device) => (
          <div key={device.device_id} className="flex items-center gap-3 border-b border-border px-3 py-2.5 last:border-b-0">
            <Monitor size={18} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <strong className="block truncate text-sm">{device.name}</strong>
              <small className="block truncate font-mono text-[10px] text-muted-foreground">{device.device_id}</small>
            </div>
            {device.device_id === identity.device && <span className="rounded-full bg-tide/15 px-2 py-0.5 text-[10px] font-bold text-tide">当前</span>}
            {device.revoked
              ? <span className="text-[10px] font-bold text-destructive">已撤销</span>
              : <Button size="sm" variant="ghost" disabled={Boolean(busy)}
                onClick={() => { setConfirmClear(false); setRevoke(device) }}>撤销</Button>}
          </div>
        ))}
      </div>
      {revoke && <div className="mt-3 grid gap-2 rounded-xl border border-border p-3 text-sm">
        <p>撤销「{revoke.name}」后，这台设备将退出登录，加密会话需要更新群密钥。</p>
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" disabled={Boolean(busy)} onClick={() => setRevoke(null)}>取消</Button>
          <Button variant="destructive" size="sm" disabled={Boolean(busy)} onClick={() => void remove(revoke)}>确认撤销设备</Button>
        </div>
      </div>}
      {issue && <p role="alert" className="mt-3 text-xs font-bold text-destructive">{issue}</p>}
      <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
        退出后保留此账号在本机的消息和设备身份，方便下次登录。
      </p>
      <div className="mt-4 flex flex-col gap-2">
        <Button variant="secondary" disabled={Boolean(busy)} onClick={() => { setBusy('logout'); void logout() }}><LogIn /> 退出当前登录</Button>
        {confirmClear ? <div className="grid gap-2 rounded-xl border border-border p-3 text-sm">
          <p>将删除此账号在本浏览器的消息、草稿、待发消息和 MLS 密钥。若这里保存着唯一的身份签发密钥，清除后将无法再用它授权新设备。</p>
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" disabled={Boolean(busy)} onClick={() => setConfirmClear(false)}>取消</Button>
            <Button variant="destructive" size="sm" disabled={Boolean(busy)} onClick={() => void logoutAndClear()}>确认退出并清除</Button>
          </div>
        </div> : <Button variant="ghost" className="justify-start text-destructive" disabled={Boolean(busy)}
          onClick={() => { setRevoke(null); setConfirmClear(true) }}>退出并清除此账号的本机数据</Button>}
      </div>
      </>}
    </Panel>
  )
}

function Workspace() {
  const { workspace, setWorkspace } = useChat()
  const close = () => setWorkspace('none')
  if (workspace === 'new' || workspace === 'group' || workspace === 'add-friend') return <NewChatPanel key={workspace} mode={workspace} close={close} />
  if (workspace === 'history') return <Panel title="查找聊天记录" close={close}><HistorySearch close={close} /></Panel>
  if (workspace === 'devices' || workspace === 'enroll') return <DevicesPanel enroll={workspace === 'enroll'} close={close} />
  return null
}

function LightboxOverlay() {
  const { client, identity, lightbox, setLightbox } = useChat()
  const { download, failed } = useMediaDownload(lightbox?.roomId ?? '')
  const mediaOptions = { encryption: lightbox?.encryption, mimeType: lightbox?.mime,
    video: lightbox?.kind === 'video' ? lightbox : undefined }
  const streamVideo = lightbox?.kind === 'video' && !lightbox.encryption
  const { url, loading } = useMediaUrl(lightbox?.roomId, streamVideo ? undefined : lightbox?.mediaId, mediaOptions)
  const [playback, setPlayback] = useState<{ media: typeof lightbox; url?: string; failed?: boolean }>()

  useEffect(() => {
    if (!lightbox || !streamVideo) return
    const controller = new AbortController()
    void openVideoStream(client, identity.generation, lightbox.roomId, lightbox, controller.signal).then(
      (url) => { if (!controller.signal.aborted) setPlayback({ media: lightbox, url }) },
      () => { if (!controller.signal.aborted) setPlayback({ media: lightbox, failed: true }) },
    )
    return () => controller.abort()
  }, [client, identity.generation, lightbox, streamVideo])

  useEffect(() => {
    if (!lightbox) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setLightbox(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightbox, setLightbox])

  if (!lightbox) return null
  const current = playback?.media === lightbox ? playback : undefined
  const source = streamVideo ? current?.url : url
  const waiting = streamVideo ? !current : loading
  return (
    <div
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-6 backdrop-blur-sm"
      onMouseDown={(event) => { if (event.target === event.currentTarget) setLightbox(null) }}
    >
      <div className="mb-3 flex w-full max-w-4xl items-center justify-between gap-3 text-white">
        <span className="truncate text-sm font-bold">{lightbox.name || '媒体预览'}</span>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void download(lightbox.mediaId, lightbox.name || 'media', mediaOptions)}
          >
            <Download size={14} /> 下载
          </Button>
          <Button variant="ghost" size="icon" className="text-white hover:bg-white/15" onClick={() => setLightbox(null)} aria-label="关闭预览">
            <X />
          </Button>
        </div>
      </div>
      {failed === lightbox.mediaId && (
        <p role="alert" className="mb-2 text-sm text-white">媒体下载失败，请重试。</p>
      )}
      <div className="flex max-h-[82dvh] max-w-[92vw] items-center justify-center">
        {(!source || current?.failed) ? (
          <div role="status" className="inline-flex items-center gap-2 text-sm font-bold text-white/80">
            {waiting ? <><Loader2 size={16} className="animate-spin" /> 正在加载媒体…</>
              : lightbox.kind === 'video' ? '无法预览此视频，可下载后播放。' : '无法加载图片'}
          </div>
        ) : lightbox.kind === 'image' ? (
          <img src={source} alt={lightbox.name} className="max-h-[82dvh] max-w-[92vw] rounded-2xl object-contain shadow-2xl" />
        ) : (
          <video src={source} controls autoPlay playsInline
            onError={() => setPlayback({ media: lightbox, failed: true })}
            className="max-h-[82dvh] max-w-[92vw] rounded-2xl bg-black shadow-2xl" />
        )}
      </div>
    </div>
  )
}

/* ───────────────── 工作区 ───────────────── */

function EmptyRoom() {
  return (
    <div className={styles.empty}>
      <svg viewBox="0 0 160 80" className={styles.emptyWaves} aria-hidden="true">
        <path d="M0 40c13-14 27-14 40 0s27 14 40 0 27-14 40 0 27 14 40 0" fill="none" stroke="var(--tide)" strokeWidth="3" strokeLinecap="round" />
        <path d="M0 58c13-14 27-14 40 0s27 14 40 0 27-14 40 0 27 14 40 0" fill="none" stroke="var(--coral)" strokeWidth="3" strokeLinecap="round" opacity=".75" />
      </svg>
      <h2>选择一段对话</h2>
      <p>从会话列表选择聊天，或使用「加好友」「创建群聊」开始联系。</p>
    </div>
  )
}

function Shell() {
  const { active, status, issue, sendIssue, infoOpen, setInfoOpen, retry, workspace, lightbox, nav, contactSelection } = useChat()
  const showChat = nav === 'chats' && Boolean(active)
  const showContacts = nav === 'contacts'

  return (
    <div className={styles.app} data-detail-open={showChat || (showContacts && Boolean(contactSelection))}>
      <CallOverlay />
      <div className={styles.workArea}>
        <Rail />
        <div className={styles.sidebarSlot}>
          <Sidebar />
        </div>

        <main className={styles.main}>
          {showChat && status.state === 'offline' && (
            <div className={styles.banner}>
              <i aria-hidden="true" /> 潮汐暂时退去 · 缓存仍可阅读，消息会排队等待发送
            </div>
          )}

          {showContacts ? <ContactView /> : showChat && active ? (
            <Fragment key={active.conversation_id}>
              <ChatHeader />
              {issue && (
                <div className={styles.notice} role="status">
                  <TriangleAlert size={16} aria-hidden="true" />
                  <span>{issue}</span>
                  <Button size="sm" variant="secondary" onClick={retry}>重试同步</Button>
                </div>
              )}
              {sendIssue && sendIssue !== issue && (
                <div className={styles.notice} role="status">
                  <TriangleAlert size={16} aria-hidden="true" />
                  <span>{sendIssue}</span>
                  <Button size="sm" variant="secondary" onClick={() => setInfoOpen(true)}>打开会话信息</Button>
                </div>
              )}
              <MessageList />
              <Composer />
            </Fragment>
          ) : (
            <EmptyRoom />
          )}
        </main>

        {showChat && infoOpen && <InfoPanel />}
      </div>
      {workspace !== 'none' && <Workspace />}
      {lightbox && <LightboxOverlay />}
    </div>
  )
}

function Booting({ children }: { children?: ReactNode }) {
  return (
    <main className="grid min-h-dvh place-items-center bg-background text-foreground">
      <div className="flex flex-col items-center gap-3 text-sm font-bold text-muted-foreground">
        <WaveMark size={42} />
        {children ?? <span className="inline-flex items-center gap-2"><Loader2 size={15} className="animate-spin" /> 正在恢复登录…</span>}
      </div>
    </main>
  )
}

// A cleanup waits for every document using this device, including token-only tabs.
function DeviceWorkspace({ device, children }: { device: string; children: ReactNode }) {
  const [ready, setReady] = useState(() => !navigator.locks)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const name = cacheLock(device)
    const lifetime = new AbortController()
    const leave = () => window.location.replace('/')
    const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(name) : null
    if (channel) channel.onmessage = leave
    else window.addEventListener('storage', (event) => {
      if (event.key === name && event.newValue) leave()
    }, { signal: lifetime.signal })
    if (navigator.locks) {
      void navigator.locks.request(name, { mode: 'shared', signal: lifetime.signal }, () => {
        if (lifetime.signal.aborted) return
        setReady(true)
        return new Promise<void>((resolve) => lifetime.signal.addEventListener('abort', () => resolve(), { once: true }))
      }).catch(() => { if (!lifetime.signal.aborted) setFailed(true) })
    }
    return () => { lifetime.abort(); channel?.close() }
  }, [device])
  if (failed) return <Booting><p role="alert">无法打开本机消息存储。</p>
    <Button onClick={() => window.location.reload()}>重试</Button></Booting>
  return ready ? children : <Booting><p role="status">正在打开本机消息…</p></Booting>
}

export default function App() {
  const [target, setTarget] = useState(pendingCleanup)
  const [clearError, setClearError] = useState(false)
  useEffect(() => {
    if (!target) return
    let cancelled = false
    async function clean(owner: CacheOwner) {
      try {
        // Another tab may have rotated the account's tokens while logout was in flight.
        const saved = loadSavedAuth()
        if (saved?.device === owner.device && saved.account === owner.account) clearSavedAuth(saved)
        const name = cacheLock(owner.device)
        if (typeof BroadcastChannel !== 'undefined') {
          const channel = new BroadcastChannel(name)
          channel.postMessage('close')
          channel.close()
        } else {
          localStorage.setItem(name, 'close')
          localStorage.removeItem(name)
        }
        if (navigator.locks) await navigator.locks.request(name, () => clearCachedChats(owner))
        else await clearCachedChats(owner)
        sessionStorage.removeItem(CLEAR_DEVICE_KEY)
        if (!cancelled) setTarget(null)
      } catch {
        if (!cancelled) setClearError(true)
      }
    }
    queueMicrotask(() => { if (!cancelled) void clean(target) })
    return () => { cancelled = true }
  }, [target])
  if (target) return <Booting>{clearError ? <>
    <p role="alert">本机数据清理未完成，请检查浏览器存储权限后重试。</p>
    <Button onClick={() => window.location.reload()}>重试清理</Button>
  </> : <p role="status">正在清除此账号的本机数据…</p>}</Booting>
  if (location.pathname === githubCallback) return <GithubReturn />
  return <AccountWorkspace />
}

function AccountWorkspace() {
  const [session, setSession] = useState<Session | null>(null)
  const currentSession = useRef<Session | null>(null)
  const [issue, setIssue] = useState('')
  const [booting, setBooting] = useState(() => loadSavedAuth() !== null)

  const activate = useCallback((next: Session | null) => {
    currentSession.current = next
    setSession(next)
  }, [])
  const endSession = useCallback((client: LimClient, reason = '') => {
    const current = currentSession.current
    if (current?.client !== client) return
    if (current.auth) clearSavedAuth(current.auth)
    setIssue(reason)
    activate(null)
  }, [activate])

  const makeSession = useCallback((auth: AuthResult): Session => {
    let currentAuth = auth
    const refreshAccess = async (signal: AbortSignal) => {
      try {
        const next = await rotateAuth(currentAuth, signal)
        currentAuth = next
        const current = currentSession.current
        if (current?.client === client) {
          activate({
            ...current, auth: next,
            identity: current.identity.generation === next.generation ? current.identity : identityFromAuth(next),
          })
        }
        return next.access_token
      } catch (error) {
        if (sessionEnded(error)) endSession(client, explain(error))
        throw error
      }
    }
    const client = new LimClient(auth.access_token, refreshAccess)
    return {
      client,
      identity: identityFromAuth(auth),
      auth,
      kind: 'account',
    }
  }, [activate, endSession])

  const enterAccount = useCallback((auth: AuthResult) => {
    saveAuth(auth)
    setIssue('')
    activate(makeSession(auth))
  }, [activate, makeSession])

  const enterDevice = useCallback((token: string, identity: Identity) => {
    setIssue('')
    activate({ client: new LimClient(token), identity, auth: null, kind: 'device' })
  }, [activate])

  useEffect(() => {
    const stored = loadSavedAuth()
    if (!stored) return
    const saved: AuthResult = stored
    rememberAccountDevice(saved)
    const controller = new AbortController()
    async function restore() {
      let auth: AuthResult = saved
      if (navigator.onLine) {
        try {
          auth = await rotateAuth(saved, controller.signal)
        } catch (error) {
          if (controller.signal.aborted) return
          if (sessionEnded(error)) {
            clearSavedAuth(saved)
            setIssue(explain(error))
            setBooting(false)
            return
          }
        }
      }
      if (!controller.signal.aborted) {
        activate(makeSession(auth))
        setBooting(false)
      }
    }
    queueMicrotask(() => {
      if (!controller.signal.aborted) void restore()
    })
    return () => controller.abort()
  }, [activate, makeSession])

  useEffect(() => {
    function accountChanged(event: StorageEvent) {
      const current = currentSession.current
      if ((event.key !== AUTH_STORAGE_KEY && event.key !== null) || !current?.auth) return
      const saved = loadSavedAuth()
      if (!saved) window.location.replace('/')
      else if (saved.account !== current.auth.account || saved.device !== current.auth.device) {
        endSession(current.client, '此浏览器已切换账号。请重新登录。')
      }
    }
    window.addEventListener('storage', accountChanged)
    return () => window.removeEventListener('storage', accountChanged)
  }, [endSession])

  const onLogout = useCallback(async () => {
    if (!session) return
    let reason = ''
    if (session.kind === 'account') {
      try {
        await session.client.logout(new AbortController().signal)
      } catch (error) {
        if (!sessionEnded(error)) reason = '已退出本机登录。服务端未确认退出，可在其他设备的「账号与设备」撤销此设备。'
      }
    }
    endSession(session.client, reason)
  }, [session, endSession])

  const client = session?.client
  const disconnect = useCallback((reason = '') => { if (client) endSession(client, reason) }, [client, endSession])

  if (booting) return <Booting />
  if (!session) {
    return <Connect issue={issue} enterAccount={enterAccount} enterDevice={enterDevice} />
  }

  return (
    <DeviceWorkspace key={session.identity.device} device={session.identity.device}>
      <ChatProvider key={session.identity.generation} client={session.client} identity={session.identity}
        disconnect={disconnect} onLogout={onLogout}>
        <Shell />
      </ChatProvider>
    </DeviceWorkspace>
  )
}
