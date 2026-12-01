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

  return <section aria-busy={busy} className="mt-4 grid gap-2.5 rounded-xl border border-border p-3 text-xs">
    <h3 className="text-sm font-bold">设备授权</h3>
    {state === null ? <p role="alert">无法读取本机信息，请检查浏览器存储权限后重试。</p>
      : state === undefined ? <p role="status">正在检查此设备…</p> : <>
      <p className="font-bold">{state.role === 'root' ? '当前为主设备（可授权新设备）' : state.role === 'authorized' ? '本机已获授权' : '本机等待授权'}</p>
      {state.role === 'new' && <>
        <p>1. 生成申请码，用原设备扫描或粘贴。本机尾号 {identity.device.slice(-8)}。</p>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(async () => setOutput(await mls.enrollmentCode()))}>生成申请码</Button>
      </>}
      {state.role !== 'authorized' && <>
        <label htmlFor="device-authorization-code" className="font-bold">{state.role === 'root' ? '1. 扫描或粘贴新设备申请码' : '2. 填入原设备生成的授权码'}</label>
        <ScanCode onCode={setCode} />
        <Input id="device-authorization-code" value={input} onChange={(event) => setCode(event.target.value)}
          placeholder="粘贴手动码" autoComplete="off" spellCheck={false} />
        {state.role === 'root' && requestDevice && <p>请与设备「{requestName || '未知设备'}」核对尾号 {requestDevice.slice(-8)}。</p>}
        <Button size="sm" disabled={busy || !input.trim() || (state.role === 'root' && !requestName)} onClick={() => void run(async (signal) => {
          if (state.role === 'root') {
            setOutput(await mls.authorizeDevice(input, signal)); setTarget(requestDevice); setResults({})
            setInfo('让新设备扫描或粘贴授权码。导入完成后，再在下方同步会话。')
          } else {
            await mls.importAuthorization(input, signal)
            setOutput(''); setInput(''); setInfo('授权已导入。请回到原设备同步会话。'); refresh()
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
      {state.role === 'new' ? <p className="text-muted-foreground">如果原设备已丢失，原有已授权设备上的记录仍可保留，密码本身无法直接解锁历史消息。</p> : <>
        {state.role === 'authorized' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(async (signal) => {
          await mls.initialize(signal); refresh(); setInfo('状态已刷新，现在可以从其他已授权设备邀请本机。')
        })}>刷新设备状态</Button>}
        <p>此设备已同步 {joined?.length ?? 0} 个会话。新加入的设备从加入后开始接收消息。</p>
        {others.length > 0 && groups.length > 0 && <>
          <label htmlFor="invite-device" className="font-bold">将已授权设备加入会话</label>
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
