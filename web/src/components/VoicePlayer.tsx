import { Download, Loader2, Pause, Play } from 'lucide-react'
import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from 'react'
import { useChat } from '../chat/chat-context'
import { fetchMediaBlob, useMediaDownload } from '../chat/media'
import type { Identity, LimClient } from '../chat/protocol'
import { formatDuration } from '../chat/rich-message'
import type { ProjectedMessage } from '../chat/rich-message'
import { db, readListenedVoices, roomKey } from '../chat/storage'
import { voiceCodec, voiceExtension } from '../chat/voice-format'
import {
  bindVoiceContinuation, cycleVoicePlaybackRate, seekVoicePlayback, subscribeVoicePlayback,
  toggleVoicePlayback, voicePlaybackRate, voicePlaybackSnapshot,
} from '../chat/voice-playback'
import type { VoiceSource } from '../chat/voice-playback'
import styles from './Message.module.css'

const EMPTY_WAVE = Array.from({ length: 28 }, () => 0.35)

function voiceSource(client: LimClient, identity: Identity, roomId: string, message: ProjectedMessage): VoiceSource | undefined {
  if (message.recalled || message.rich?.kind !== 'voice') return
  const { voice } = message.rich
  const room = roomKey(identity, roomId)
  return {
    room,
    key: `${room}/${message.seq ?? message.id}`,
    unheardSeq: message.own ? undefined : message.seq,
    mime: voice.mime,
    duration: Number.isFinite(voice.duration) && voice.duration > 0 ? voice.duration : 1,
    fetch: (signal) => fetchMediaBlob(
      () => client.fetchMedia(identity.generation, roomId, voice.mediaId, signal),
      { encryption: voice.encryption, mimeType: voice.mime },
    ),
  }
}

export function VoicePlaybackScope() {
  const { active, client, identity, projected } = useChat()
  const roomId = active?.conversation_id
  const scopedRoom = roomId ? roomKey(identity, roomId) : ''
  const findNext = useEffectEvent(async (room: string, after: string, signal: AbortSignal) => {
    const heard = await readListenedVoices(room)
    if (!roomId || room !== scopedRoom || signal.aborted) return
    const messages = projected.messages
    const index = messages.findIndex((message) => message.seq === after)
    if (index === -1) return
    for (let i = index + 1; i < messages.length; i += 1) {
      const next = messages[i]
      if (!next.seq || next.own || heard.has(next.seq)) continue
      const source = voiceSource(client, identity, roomId, next)
      if (source) return source
    }
  })

  useEffect(() => {
    if (scopedRoom) return bindVoiceContinuation(scopedRoom, (after, signal) => findNext(scopedRoom, after, signal))
  }, [scopedRoom])
  return null
}

export function VoicePlayer({ roomId, message }: { roomId: string; message: ProjectedMessage }) {
  const { client, identity } = useChat()
  const source = voiceSource(client, identity, roomId, message)
  const { download, failed } = useMediaDownload(roomId)
  const [cue, setCue] = useState(0)
  const key = source?.key ?? ''
  const room = source?.room ?? ''
  const seq = source?.unheardSeq
  const playback = useSyncExternalStore(subscribeVoicePlayback, () => voicePlaybackSnapshot(key))
  const rate = useSyncExternalStore(subscribeVoicePlayback, voicePlaybackRate)
  const listened = useLiveQuery(async () => {
    if (!seq) return true
    return db.listenedVoices.get([room, seq]).then(Boolean).catch(() => false)
  }, [room, seq])
  if (!source || message.rich?.kind !== 'voice') return null

  const { voice } = message.rich
  const playing = playback?.phase === 'playing'
  const loading = playback?.phase === 'loading'
  const unheard = Boolean(seq && listened === false && !playback?.started)
  const duration = playback?.duration ?? source.duration
  const elapsed = playback && playback.phase !== 'ended' && playback.phase !== 'error' ? playback.elapsed : cue * duration
  const ratio = Math.max(0, Math.min(1, elapsed / duration))
  const bars = voice.waveform.length ? voice.waveform : EMPTY_WAVE
  const format = [voice.codec ?? voiceCodec(voice.mime), voice.mime.split(';', 1)[0]].join(' · ')
  const filename = voice.name || `voice.${voiceExtension(voice.mime)}`

  return (
    <>
      <div className={styles.voice}>
        <button
          type="button"
          className={styles.playBtn}
          onClick={() => {
            void toggleVoicePlayback(source, cue)
            setCue(0)
          }}
          aria-label={loading ? '取消加载语音' : playing ? '暂停语音' : '播放语音'}
        >
          {loading ? <Loader2 size={15} className="animate-spin" />
            : playing ? <Pause size={15} fill="currentColor" />
              : <Play size={15} fill="currentColor" className="ml-0.5" />}
        </button>
        <div className={styles.wave}>
          <div className={styles.waveBars} aria-hidden="true">
            {bars.map((height, index) => (
              <span
                key={index}
                className={styles.bar}
                data-played={(index + 1) / bars.length <= ratio}
                style={{ height: `${Math.max(16, Math.min(100, Math.round(height * 100)))}%` }}
              />
            ))}
          </div>
          <input
            className={styles.waveSeek}
            type="range"
            min={0}
            max={1000}
            value={Math.round(ratio * 1000)}
            aria-label="语音播放进度"
            aria-valuetext={`${formatDuration(elapsed)} / ${formatDuration(duration)}`}
            onChange={(event) => {
              const position = Number(event.currentTarget.value) / 1000
              if (playback && (loading || playing || playback.phase === 'paused')) seekVoicePlayback(key, position)
              else setCue(position)
            }}
          />
        </div>
        <span className="min-w-7 text-right text-xs font-bold tabular-nums opacity-85">
          {formatDuration(elapsed > 0 ? elapsed : duration)}
        </span>
        <button
          type="button"
          className={styles.voiceRate}
          aria-label={`当前语音倍速 ${rate} 倍，点击切换`}
          onClick={cycleVoicePlaybackRate}
        >
          {rate}x
        </button>
        {unheard && <span className={styles.unheardVoice} role="img" aria-label="未听语音" />}
      </div>
      {playback?.error && (
        <div className="max-w-72 px-1 pb-1 text-xs">
          <p role="status" className="py-1">
            {playback.error === 'format' ? `当前浏览器无法播放这段语音（${format}）。`
              : playback.error === 'media' ? '语音加载失败，请重试。'
                : '浏览器需要手动确认播放，请再点一次播放。'}
          </p>
          {playback.error === 'format' && (
            <button
              type="button"
              className="inline-flex items-center gap-1 py-1 underline"
              onClick={() => void download(voice.mediaId, filename, { encryption: voice.encryption, mimeType: voice.mime })}
            >
              <Download size={13} /> 下载音频文件
            </button>
          )}
          {failed === voice.mediaId && <p role="alert">音频下载失败，请重试。</p>}
        </div>
      )}
    </>
  )
}
