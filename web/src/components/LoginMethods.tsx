import { useEffect, useState } from 'react'
import { validEmail } from '../chat/auth'
import { useChat } from '../chat/chat-context'
import { startGithub } from '../chat/github'
import { explain, providers } from '../chat/protocol'
import type { LoginMethods as Methods, Providers } from '../chat/protocol'
import { Button } from './ui/button'
import { Input } from './ui/input'

export function LoginMethods() {
  const { client, identity } = useChat()
  const [methods, setMethods] = useState<Methods | null>(null)
  const [github, setGithub] = useState<Providers['github']>()
  const [email, setEmail] = useState('')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loadKey, setLoadKey] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void Promise.all([client.loginMethods(identity.generation, controller.signal), providers(controller.signal)])
      .then(([result, available]) => {
        if (controller.signal.aborted) return
        setMethods(result); setEmail(result.email); setGithub(available.github); setError('')
      }).catch((caught: unknown) => { if (!controller.signal.aborted) setError(explain(caught)) })
    return () => controller.abort()
  }, [client, identity.generation, loadKey])

  async function change(operation: () => Promise<Methods>, message: string) {
    setBusy(true); setError(''); setStatus('')
    try {
      const result = await operation()
      setMethods(result); setEmail(result.email); setStatus(message)
    } catch (caught) { setError(explain(caught)) } finally { setBusy(false) }
  }

  return <section className="mt-4 grid gap-2 border-t border-border pt-4">
    {!methods && !error && <p role="status" className="text-xs">正在读取登录方式…</p>}
    {methods?.has_password && <form className="grid gap-1.5" onSubmit={(event) => {
      event.preventDefault()
      const value = email.trim()
      if (value && !validEmail(value)) { setError('请输入完整的邮箱地址。'); return }
      void change(() => client.setEmail(identity.generation, value, AbortSignal.timeout(15_000)), value ? '登录邮箱已保存。' : '登录邮箱已移除。')
    }}>
      <label className="text-xs" htmlFor="login-email">登录邮箱（仅自己可见）</label>
      <div className="flex items-center gap-2">
        <Input id="login-email" type="email" autoComplete="email" placeholder="name@example.com" value={email}
          onChange={(event) => { setEmail(event.target.value); setStatus(''); setError('') }} />
        <Button size="sm" disabled={busy || email.trim() === methods.email}>保存</Button>
      </div>
    </form>}
    {methods && (methods.github_handle || github) && <div className="flex items-center justify-between gap-2 text-xs">
      <span>{methods.github_handle ? `已绑定 GitHub @${methods.github_handle}` : '使用 GitHub 登录此账号'}</span>
      {methods.github_handle ? methods.has_password && <Button size="sm" variant="secondary" disabled={busy}
        onClick={() => void change(() => client.setGithub(identity.generation, undefined, AbortSignal.timeout(15_000)), 'GitHub 绑定已解除。')}>解除绑定</Button>
        : github && <Button size="sm" variant="secondary" disabled={busy} onClick={() => {
          setBusy(true)
          void startGithub(github, identity).catch((caught: unknown) => { setError(explain(caught)); setBusy(false) })
        }}>绑定 GitHub</Button>}
    </div>}
    {status && <p role="status" className="text-xs">{status}</p>}
    {error && <p role="alert" className="text-xs text-destructive">{error} {!methods &&
      <button type="button" onClick={() => setLoadKey((value) => value + 1)}>重试</button>}</p>}
  </section>
}
