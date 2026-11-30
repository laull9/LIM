import {
  AudioLines, ChevronDown, ChevronUp, Headphones, Mic, MicOff, Phone, PhoneOff, Volume2, X,
} from 'lucide-react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { useChat } from '../chat/chat-context'
import type { CallController } from '../chat/call'
import { avatarInitials, contactName, directPeer, roomColor } from '../chat/naming'
import type { Conversation } from '../chat/protocol'
import { CALL_OUTCOME_LABEL, formatDuration } from '../chat/rich-message'
import { Button } from './ui/button'
import { WaveStack } from './WaveDecor'
import styles from './CallOverlay.module.css'

export function CallButton({ conversation, label = '语音通话' }: { conversation: Conversation; label?: string }) {
  const { identity, startCall, callUnavailable, call } = useChat()
  const state = useSyncExternalStore(call.subscribe, call.getSnapshot)
  const [issue, setIssue] = useState('')
  if (conversation.kind !== 'direct') return null
  const disabled = callUnavailable(directPeer(conversation, identity.account)?.account)
    || (state.phase !== 'idle' && state.phase !== 'ended' ? '已有通话正在进行。' : '')
  return (
    <>
      <span className="inline-flex" title={disabled || label}>
        <Button size="icon" variant="ghost" aria-label={disabled ? `${label}，${disabled}` : label}
          aria-disabled={Boolean(disabled)} className={disabled ? 'opacity-50' : ''}
          onClick={() => {
            if (disabled) return
            setIssue('')
            void startCall(conversation).catch((error: unknown) =>
              setIssue(error instanceof Error ? error.message : '无法发起语音通话。'))
          }}><Phone aria-hidden="true" /></Button>
      </span>
      {issue && <span className={styles.buttonError} role="alert">{issue}</span>}
    </>
  )
}

function CallClock({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(performance.now()), 250)
    return () => clearInterval(timer)
  }, [])
  return <span className={styles.clock}>{formatDuration((now - startedAt) / 1000).padStart(5, '0')}</span>
}

const EMPTY_BARS = Array<number>(22).fill(0)

function CallMeters({ call }: { call: CallController }) {
  const [history, setHistory] = useState({ microphone: EMPTY_BARS, remote: EMPTY_BARS })
  useEffect(() => {
    const timer = setInterval(() => {
      const { microphone, remote } = call.levels()
      setHistory((previous) => ({
        microphone: [...previous.microphone.slice(1), microphone],
        remote: [...previous.remote.slice(1), remote],
      }))
    }, 82)
    return () => clearInterval(timer)
  }, [call])
  return (
    <div className={styles.meters}>
      {([['麦克风', Mic, history.microphone], ['对方声音', Volume2, history.remote]] as const).map(([name, Icon, bars]) => (
        <div className={styles.meter} key={name}>
          <span className={styles.meterLabel}><Icon size={13} aria-hidden="true" />{name}</span>
          <div className={styles.bars} aria-hidden="true">
            {bars.map((value, index) => <i key={index} style={{ height: `${3 + Math.round(22 * value)}px` }} />)}
          </div>
        </div>
      ))}
    </div>
  )
}

function CallDevices({ call, inputId, outputId }: { call: CallController; inputId: string; outputId: string }) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')

  useEffect(() => {
    let alive = true
    const refresh = () => void call.devices().then((list) => {
      if (alive) setDevices(list)
    }).catch(() => {
      if (alive) setIssue('无法读取音频设备。')
    })
    refresh()
    navigator.mediaDevices?.addEventListener('devicechange', refresh)
    return () => {
      alive = false
      navigator.mediaDevices?.removeEventListener('devicechange', refresh)
    }
  }, [call])

  async function change(kind: 'input' | 'output', id: string) {
    setBusy(true)
    setIssue('')
    try {
      if (kind === 'input') await call.changeInput(id)
      else await call.changeOutput(id)
    } catch (error) {
      setIssue(error instanceof Error ? error.message : '切换设备失败。')
    } finally {
      setBusy(false)
    }
  }

  const inputs = devices.filter((device) => device.kind === 'audioinput')
  const outputs = devices.filter((device) => device.kind === 'audiooutput')

  return (
    <details className={styles.devices}>
      <summary><Headphones size={15} aria-hidden="true" /> 音频设备</summary>
      <fieldset disabled={busy}>
        <label>麦克风
          <select value={inputId} onChange={(event) => void change('input', event.target.value)}>
            <option value="">系统默认</option>
            {inputId && !inputs.some((device) => device.deviceId === inputId) && <option value={inputId}>设备已断开</option>}
            {inputs.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `麦克风 ${index + 1}`}</option>)}
          </select>
        </label>
        <label>扬声器
          {call.canChangeOutput ? <select value={outputId} onChange={(event) => void change('output', event.target.value)}>
            <option value="">系统默认</option>
            {outputId && !outputs.some((device) => device.deviceId === outputId) && <option value={outputId}>设备已断开</option>}
            {outputs.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `扬声器 ${index + 1}`}</option>)}
          </select> : <span>系统默认 · 浏览器未开放切换</span>}
        </label>
        {issue && <p className="text-destructive" role="alert">{issue}</p>}
      </fieldset>
    </details>
  )
}

export function CallOverlay() {
  const { call, rooms, identity, contacts, remarks } = useChat()
  const state = useSyncExternalStore(call.subscribe, call.getSnapshot)
  const [collapsedId, setCollapsedId] = useState('')
  const endedId = state.phase === 'ended' && !state.issue ? state.id : undefined
  useEffect(() => {
    if (!endedId) return
    const timer = setTimeout(() => call.reset(), 5_000)
    return () => clearTimeout(timer)
  }, [call, endedId])

  if (state.phase === 'idle') return null
  const room = rooms.find((entry) => entry.conversation_id === state.roomId)
  const peer = (room && directPeer(room, identity.account)) || contacts.find((entry) => entry.account === state.peerAccount)
  const peerName = peer ? contactName(peer, remarks) : state.peerAccount ? `联系人 ${state.peerAccount.slice(-6)}` : '语音通话'
  const mini = state.phase === 'active' && collapsedId === state.id
  const status = state.phase === 'incoming' ? '语音来电'
    : state.phase === 'outgoing' ? (state.ringing ? '等待对方接听' : '正在呼叫')
      : state.phase === 'connecting' ? '正在建立语音连接'
        : state.phase === 'ended' ? CALL_OUTCOME_LABEL[state.outcome] : '通话中'
  const mute = (
    <Button variant="ghost" size="icon-sm" aria-pressed={state.muted}
      aria-label={state.muted ? '取消静音' : '静音'} title={state.muted ? '取消静音' : '静音'}
      onClick={() => call.toggleMute()}>{state.muted ? <MicOff /> : <Mic />}</Button>
  )
  const hangup = (
    <Button variant="coral" size="icon-sm" aria-label="挂断" title="挂断" onClick={() => call.hangup()}>
      <PhoneOff />
    </Button>
  )

  if (mini) return (
    <section className={styles.mini} aria-label="迷你通话条">
      <AudioLines className="shrink-0 text-tide" size={17} aria-hidden="true" />
      <strong className="min-w-0 truncate">{peerName}</strong>
      {state.startedAt !== undefined && <CallClock startedAt={state.startedAt} />}
      {(state.issue || state.playbackBlocked) && <span className="min-w-0 truncate text-xs text-destructive" role="status">
        {state.issue || '点击展开并播放通话音频'}
      </span>}
      <div className={styles.miniActions}>
        {mute}
        <Button variant="ghost" size="icon-sm" aria-label="展开通话" title="展开通话"
          onClick={() => setCollapsedId('')}><ChevronDown /></Button>
        {hangup}
      </div>
    </section>
  )

  return (
    <section className={styles.overlay} data-incoming={state.phase === 'incoming'} aria-label="语音通话">
      <div className={styles.heading}>
        <WaveStack className={styles.waves} />
        <span className={styles.avatar} style={{ backgroundColor: roomColor(peer?.account || state.roomId) }} aria-hidden="true">
          {avatarInitials(peerName)}
        </span>
        <div className={styles.name}>
          <p role="status">{status}</p>
          <h2 title={peerName}>{peerName}</h2>
          <div className={styles.details}>
            {room && <span className={styles.profile}>{room.profile === 'mls' ? 'MLS 会话' : 'Host 会话'}</span>}
            {state.phase === 'active' && state.startedAt !== undefined && <CallClock startedAt={state.startedAt} />}
          </div>
        </div>
        {state.phase === 'active' && <Button size="icon-sm" variant="ghost" aria-label="折叠通话" title="折叠通话"
          className="self-start" onClick={() => setCollapsedId(state.id)}><ChevronUp /></Button>}
        {state.phase === 'ended' && <Button size="icon-sm" variant="ghost" aria-label="关闭通话通知"
          className="self-start" onClick={() => call.reset()}><X /></Button>}
      </div>
      {state.phase === 'active' && <>
        <CallMeters call={call} />
        <CallDevices key={state.id} call={call} inputId={state.inputId} outputId={state.outputId} />
      </>}
      {state.issue && <p role="alert" className={styles.issue}>{state.issue}</p>}
      {state.phase !== 'ended' && (
        <div className={styles.actions}>
          {state.playbackBlocked && <Button size="sm" variant="secondary" onClick={() => void call.playRemoteAudio()}>
            <Volume2 /> 启用通话音频
          </Button>}
          {state.phase === 'incoming' ? <>
            <Button variant="coral" onClick={() => call.rejectCall()}><PhoneOff /> 拒接</Button>
            <Button onClick={() => void call.acceptCall()}><Phone /> 接听</Button>
          </> : <>
            {state.phase === 'active' && mute}
            <Button variant="coral" onClick={() => call.hangup()}>
              <PhoneOff /> {state.phase === 'outgoing' ? '取消呼叫' : '挂断'}
            </Button>
          </>}
        </div>
      )}
    </section>
  )
}
