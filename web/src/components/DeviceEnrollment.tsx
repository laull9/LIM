import { useCallback, useEffect, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { useChat } from '../chat/chat-context'
import { roomTitle } from '../chat/naming'
import { explain } from '../chat/protocol'
import type { Device } from '../chat/protocol'
import { db, directoryScope } from '../chat/storage'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { EnrollmentQr, ScanCode } from './EnrollmentQr'

export function DeviceEnrollment({ devices, refreshDevices }: {
  devices: Device[]; refreshDevices: (signal: AbortSignal) => Promise<void>
}) {
  const { mls, identity, rooms, remarks, inviteDevice, refresh } = useChat()
  const state = useLiveQuery(() => mls.enrollmentStatus().catch(() => null), [mls])
  const joined = useLiveQuery(() => db.mlsGroups.where('room').startsWith(directoryScope(identity) + '/').primaryKeys().catch(() => undefined), [identity])
  const [input, setInput] = useState('')
  const [output, setOutput] = useState('')
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState(false)
  const [info, setInfo] = useState('')
  const [issue, setIssue] = useState('')
  const [results, setResults] = useState<Record<string, string>>({})
  const lifetime = useRef<AbortController | null>(null)
  useEffect(() => { const controller = new AbortController(); lifetime.current = controller; return () => controller.abort() }, [])
  const groups = rooms.filter((entry) => entry.profile === 'mls')
  const others = devices.filter((entry) => !entry.revoked && entry.device_id !== identity.device)
  const requestDevice = mls.enrollmentDevice(input)
  useEffect(() => {
    if (!requestDevice) return
    const controller = new AbortController()
    void refreshDevices(controller.signal)
    return () => controller.abort()
  }, [requestDevice, refreshDevices])
  const requestName = others.find((entry) => entry.device_id === requestDevice)?.name
  const setCode = useCallback((value: string) => { setInput(value); setIssue(''); setInfo(''); setOutput('') }, [])

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (busy || !lifetime.current) return
    setBusy(true); setInfo(''); setIssue('')
    const signal = AbortSignal.any([lifetime.current.signal, AbortSignal.timeout(90_000)])
    try { await action(signal) } catch (error) { if (!lifetime.current?.signal.aborted) setIssue(explain(error)) }
    finally { if (!lifetime.current?.signal.aborted) setBusy(false) }
  }

  async function invite(signal: AbortSignal) {
    setResults({})
    for (const room of groups) {
      signal.throwIfAborted()
      const id = room.conversation_id
      setResults((old) => ({ ...old, [id]: '正在加入…' }))
      try {
        const added = await inviteDevice(room, target, signal)
        setResults((old) => ({ ...old, [id]: added ? '已发出加入邀请' : '设备已在会话内' }))
      } catch (error) { setResults((old) => ({ ...old, [id]: explain(error) })) }
    }
    refresh()
  }

  return <section aria-busy={busy} className="mt-4 grid gap-2 rounded-xl border border-border p-3 text-xs">
    <h3 className="text-sm font-bold">加密设备授权</h3>
    {state === null ? <p role="alert">无法读取本机密钥，请允许浏览器使用站点存储后重试。</p>
      : state === undefined ? <p role="status">正在检查此设备…</p> : <>
      <p className="font-bold">{state.role === 'root' ? '本机是身份登记设备' : state.role === 'authorized' ? '本机已获授权' : '本机等待授权'}</p>
      {state.role === 'new' && <>
        <p>1. 生成申请码，交给最初登记此账号加密身份的设备。核对本机编号 {identity.device.slice(-8)}。</p>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(async () => setOutput(await mls.enrollmentCode()))}>生成申请码</Button>
      </>}
      {state.role !== 'authorized' && <>
        <label htmlFor="device-authorization-code" className="font-bold">{state.role === 'root' ? '1. 核对新设备申请码' : '2. 填入登记设备签发的授权码'}</label>
        <ScanCode onCode={setCode} />
        <Input id="device-authorization-code" value={input} onChange={(event) => setCode(event.target.value)}
          placeholder="粘贴手动码" autoComplete="off" spellCheck={false} />
        {state.role === 'root' && requestDevice && <p>请与设备「{requestName || '未知设备'}」核对编号 {requestDevice.slice(-8)}。</p>}
        <Button size="sm" disabled={busy || !input.trim() || (state.role === 'root' && !requestName)} onClick={() => void run(async (signal) => {
          if (state.role === 'root') {
            setOutput(await mls.authorizeDevice(input, signal)); setTarget(requestDevice); setResults({})
            setInfo('让新设备扫描或粘贴授权码。导入完成后，再将它加入下方的加密会话。')
          } else {
            await mls.importAuthorization(input, signal)
            setOutput(''); setInput(''); setInfo('授权已导入。请回到原设备，将本机加入需要的加密会话。'); refresh()
          }
        })}>{state.role === 'root' ? '签发授权码' : '导入授权码'}</Button>
      </>}
      {output && <div className="grid gap-2 rounded-lg bg-muted p-2">
        <EnrollmentQr key={output} value={output} /><output aria-label="设备手动码" className="block max-h-16 select-all overflow-auto break-all">{output}</output>
        <Button size="sm" variant="secondary" onClick={async () => {
          try {
            await navigator.clipboard.writeText(output)
            setIssue(''); setInfo('已复制，可在另一台设备粘贴。')
          } catch { setInfo(''); setIssue('请选中上方手动码并复制。') }
        }}>复制手动码</Button>
      </div>}
      {state.role === 'new' ? <p className="text-muted-foreground">登记设备或其本机密钥已丢失时，保留现有授权设备上的聊天记录。登录密码无法恢复这把签发密钥。</p> : <>
        {state.role === 'authorized' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(async (signal) => {
          await mls.initialize(signal); refresh(); setInfo('本机登记已同步，可以从已加入会话的设备发出邀请。')
        })}>刷新加密登记</Button>}
        <p>此设备已同步 {joined?.length ?? 0} 个加密会话。新加入的设备从加入时开始接收消息。</p>
        {others.length > 0 && groups.length > 0 && <>
          <label htmlFor="invite-device" className="font-bold">将已授权设备加入加密会话</label>
          <select id="invite-device" className="rounded border bg-card p-2" disabled={busy} value={target}
            onChange={(event) => { setTarget(event.target.value); setResults({}) }}>
            <option value="">选择已导入授权码的设备</option>
            {others.map((entry) => <option key={entry.device_id} value={entry.device_id}>{entry.name} · {entry.device_id.slice(-8)}</option>)}
          </select>
          <Button size="sm" variant="secondary" disabled={!target || busy} onClick={() => void run(invite)}>同步会话授权</Button>
          <ul aria-live="polite">{groups.filter((room) => results[room.conversation_id]).map((room) =>
            <li key={room.conversation_id}>{roomTitle(room, identity.account, remarks)} · {results[room.conversation_id]}</li>)}</ul>
        </>}
        <details><summary>本机安全码</summary><code className="mt-1 block select-all break-words">{state.fingerprint.match(/.{1,4}/g)?.join(' ')}</code></details>
      </>}
    </>}
    {info && <p role="status">{info}</p>}
    {issue && <p role="alert" className="text-destructive">{issue}</p>}
  </section>
}
