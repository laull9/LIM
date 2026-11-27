import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { finishLoginTicket, loadSavedAuth, rotateAuth, saveAuth } from '../chat/auth'
import { githubCallback, takeGithubReturn } from '../chat/github'
import { exchangeGithub, explain, LimClient, LimError } from '../chat/protocol'
import type { LoginProof } from '../chat/protocol'
import { Button } from './ui/button'
import { Input } from './ui/input'

export function GithubReturn() {
  const [proof, setProof] = useState<LoginProof | null>(null)
  const [name, setName] = useState('')
  const [issue, setIssue] = useState('')
  const [busy, setBusy] = useState(true)
  const [linked, setLinked] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function complete() {
      const params = new URLSearchParams(location.search)
      history.replaceState(null, '', githubCallback)
      const { attempt, code } = takeGithubReturn(params)
      const result = await exchangeGithub(code, attempt.verifier, signal)
      if (attempt.account) {
        const saved = loadSavedAuth()
        if (!saved || saved.account !== attempt.account || saved.device !== attempt.device) throw new LimError('github_session_changed')
        const auth = await rotateAuth(saved, signal)
        const client = new LimClient(auth.access_token)
        await client.setGithub(auth.generation, result.ticket, signal)
        setLinked(true)
      } else if (result.username) {
        saveAuth(await finishLoginTicket(result, undefined, signal))
        location.replace('/')
      } else {
        setProof(result)
        setName(result.handle.replace(/[^a-z0-9_]/gi, '_').slice(0, 24))
      }
    }
    queueMicrotask(() => {
      if (!signal.aborted) void complete().catch((error: unknown) => {
        if (!signal.aborted) setIssue(explain(error))
      }).finally(() => { if (!signal.aborted) setBusy(false) })
    })
    return () => controller.abort()
  }, [])

  async function create(event: FormEvent) {
    event.preventDefault()
    if (!proof || busy) return
    setIssue('')
    setBusy(true)
    try {
      saveAuth(await finishLoginTicket(proof, name.trim(), AbortSignal.timeout(20_000)))
      location.replace('/')
    } catch (error) {
      setIssue(explain(error))
      if (error instanceof LimError && error.kind === 'login_ticket_expired') setProof(null)
      setBusy(false)
    }
  }

  return <main className="grid min-h-dvh place-items-center bg-background p-5">
    <section className="grid w-full max-w-sm gap-4 rounded-2xl border bg-card p-6 text-foreground">
      <h1 className="text-xl font-bold">{linked ? 'GitHub 已绑定' : proof ? '选择 LIM 用户名' : 'GitHub 登录'}</h1>
      {busy && <p role="status">正在确认身份…</p>}
      {linked && <p className="text-sm">下次可以使用这个 GitHub 账号登录。</p>}
      {proof && <form onSubmit={create} className="grid gap-3">
        <p className="text-sm">已授权 GitHub @{proof.handle}。创建新账号后，朋友可用这个用户名找到你。</p>
        <label htmlFor="github-name">用户名</label>
        <Input id="github-name" required pattern="[A-Za-z0-9_]{3,24}" title="3–24 个字母、数字或下划线"
          autoComplete="username" value={name} onChange={(event) => setName(event.target.value)} />
        <Button disabled={busy}>创建账号并进入</Button>
        <p className="text-xs text-muted-foreground">已有 LIM 账号？请先用密码登录，再到「账号与设备」绑定 GitHub。</p>
      </form>}
      {issue && <p role="alert" className="text-sm text-destructive">{issue}</p>}
      <Button variant="secondary" onClick={() => location.replace('/')}>{linked ? '返回会话' : '返回登录'}</Button>
    </section>
  </main>
}
