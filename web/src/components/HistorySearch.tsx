import { useEffect, useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { useChat } from '../chat/chat-context'
import { roomTitle } from '../chat/naming'
import { directoryScope, searchHistory } from '../chat/storage'
import { Input } from './ui/input'

export function HistorySearch({ close }: { close: () => void }) {
  const { identity, rooms, remarks, openRoom } = useChat()
  const [query, setQuery] = useState('')
  const [needle, setNeedle] = useState('')
  const scope = directoryScope(identity)
  const titles = useMemo(() => new Map(rooms.map((room) => [room.conversation_id, roomTitle(room, identity.account, remarks)])),
    [rooms, remarks, identity.account])
  useEffect(() => {
    const timer = setTimeout(() => setNeedle(query.trim()), 160)
    return () => clearTimeout(timer)
  }, [query])
  const result = useLiveQuery(async () => {
    try { return { needle, hits: await searchHistory(scope, new Set(titles.keys()), needle), failed: false } }
    catch { return { needle, hits: [], failed: true } }
  }, [scope, titles, needle])
  return <div className="grid gap-3">
    <label htmlFor="history-query" className="text-sm">搜索所有会话在此设备已保存的消息和附件名</label>
    <Input id="history-query" type="search" autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="消息内容或文件名" />
    {query.trim() && (result?.needle !== query.trim() ? <p role="status">正在查找…</p> : result.failed ?
      <p role="alert">无法读取本机消息索引，请重新打开搜索。</p> : <>
        <p role="status" className="text-xs text-muted-foreground">{result.hits.length ? `最近匹配的 ${result.hits.length} 条消息` : '本机已保存的消息中没有找到匹配内容。'}</p>
        <div className="divide-y divide-border">{result.hits.map((hit) => <button type="button" key={hit.room + hit.seq}
          className="grid w-full gap-1 rounded-md px-2 py-2 text-left hover:bg-muted"
          onClick={() => { openRoom(hit.room, hit.seq); close() }}>
          <span className="flex justify-between gap-2 text-xs text-muted-foreground">
            <strong className="truncate text-foreground">{titles.get(hit.room)}</strong>
            <time>{hit.at ? new Date(hit.at).toLocaleDateString() : ''}</time>
          </span><span className="line-clamp-2 break-all text-sm">{hit.snippet}</span>
        </button>)}</div>
      </>)}
  </div>
}
