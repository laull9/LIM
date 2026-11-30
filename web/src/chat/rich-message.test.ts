import { describe, expect, it } from 'vitest'
import { encryptMediaBlob } from './encrypted-media'
import { contactName, roomTitle, senderLabel } from './naming'
import { hasEncryptedAttachments, parseRichMessage, projectTimeline, searchMessages, summarizeContent } from './rich-message'
import type { RichPayload } from './rich-message'

describe('voice rich messages', () => {
  const voice = { mediaId: crypto.randomUUID(), mime: 'audio/ogg;codecs=opus', duration: 12.4, waveform: [0.12, 0.81] }
  const payload = { v: 1, lim_msg: true, kind: 'voice', voice } satisfies RichPayload

  it('retains codec and encryption in the voice payload', async () => {
    const { encryption } = await encryptMediaBlob(new Blob(['voice']))
    const encrypted = { ...payload, voice: { ...voice, codec: 'opus', encryption } } satisfies RichPayload
    const message = parseRichMessage('application/json', JSON.stringify(encrypted))
    expect(message).toEqual(encrypted)
    expect(hasEncryptedAttachments(encrypted)).toBe(true)
  })

  it('parses older host recordings without codec or encryption', () => {
    expect(parseRichMessage('application/json', JSON.stringify(payload))).toEqual(payload)
    expect(hasEncryptedAttachments(payload)).toBe(false)
  })

  it('requires per-file encryption for every image in an MLS album', async () => {
    const { encryption } = await encryptMediaBlob(new Blob(['image']))
    const image = { mediaId: crypto.randomUUID(), mime: 'image/png', name: 'image.png', size: 5 }
    const encrypted = { ...image, encryption }
    const album = { v: 1, lim_msg: true, kind: 'image', images: [encrypted] } satisfies RichPayload
    expect(hasEncryptedAttachments(album)).toBe(true)
    expect(hasEncryptedAttachments({ ...album, images: [encrypted, image] })).toBe(false)
  })
})

describe('call record and contact names', () => {
  const peer = { account: crypto.randomUUID(), username: 'alice', display_name: 'Alice' }
  const ownAccount = crypto.randomUUID()
  const device = crypto.randomUUID()
  const remarks = new Map([[peer.account, '工作伙伴']])
  const call = { callId: crypto.randomUUID(), media: 'audio', outcome: 'completed', duration: 192 } as const
  const payload = { v: 1, lim_msg: true, kind: 'call_record', call, ts: 1000 } satisfies RichPayload
  const row = { room: 'r', seq: '1', order: '0000000000000000001', id: 'event', device, account: peer.account,
    username: peer.username, display_name: peer.display_name, text: JSON.stringify(payload), type: 'application/json' } as const

  it('validates and projects a call record while using the local remark for its sender', () => {
    expect(parseRichMessage(row.type, row.text)).toEqual(payload)
    expect(summarizeContent(row.type, row.text)).toBe('[语音通话]')
    expect(hasEncryptedAttachments(payload)).toBe(true)
    expect(projectTimeline([row], ownAccount, device, '我', remarks).messages[0])
      .toMatchObject({ kind: 'call_record', senderName: '工作伙伴', rich: payload })
    for (const malformed of [{ ...call, duration: -1 }, { ...call, outcome: 'unknown' }, undefined]) {
      expect(parseRichMessage(row.type, JSON.stringify({ ...payload, call: malformed }))).toBeNull()
    }
  })

  it('uses remark, display_name, then @username for contact, direct room and sender labels', () => {
    expect(contactName({ ...peer, remark: '本地备注' })).toBe('本地备注')
    expect(contactName({ ...peer, remark: ' ' })).toBe('Alice')
    expect(contactName({ ...peer, display_name: '' })).toBe('@alice')
    expect(senderLabel(row, remarks)).toBe('工作伙伴')
    expect(senderLabel(row)).toBe('Alice')
    expect(senderLabel({ ...row, display_name: '' })).toBe('@alice')
    expect(roomTitle({
      kind: 'direct', profile: 'host', conversation_id: 'r', after: '0', last_seq: '0', members: [peer],
    }, ownAccount, remarks)).toBe('工作伙伴')
  })
})

describe('chat history compatibility and search', () => {
  function message(seq: string, payload: unknown) {
    return {
      room: 'r', seq, order: seq, id: crypto.randomUUID(), device: 'd', account: 'a',
      text: JSON.stringify(payload), type: 'application/json' as const,
    }
  }
  const envelope = { v: 1, lim_msg: true }

  it('keeps a readable JSON fallback for incomplete or unknown cards and processes subsequent messages', () => {
    const rows = [
      { ...envelope, kind: 'image' }, { ...envelope, kind: 'voice', voice: {} },
      { ...envelope, kind: 'pin', targetSeq: '1', pinned: 'yes' }, { ...envelope, kind: 'future' },
    ].map((payload, i) => message(String(i + 1), payload))
    rows.push(message('5', { ...envelope, kind: 'text', text: '后续文字' }))
    expect(projectTimeline(rows, 'a', 'd', '我').messages.map((entry) => entry.kind))
      .toEqual(['raw_json', 'raw_json', 'raw_json', 'raw_json', 'text'])
    for (const row of rows.slice(0, 4)) expect(summarizeContent(row.type, row.text)).toBe(row.text.slice(0, 80))
  })

  it('finds filenames, code, places and poll options while excluding recalled messages', () => {
    const file = { mediaId: crypto.randomUUID(), name: 'Budget.xlsx', ext: 'xlsx', mime: 'application/octet-stream', size: 15 }
    const payloads = [
      { kind: 'file', file }, { kind: 'code', code: { lang: 'sql', content: 'SELECT budget' } },
      { kind: 'poll', poll: { question: '午餐', options: ['食堂', '咖啡馆'] } },
      { kind: 'location', location: { name: '咖啡馆', address: '北街 12 号' } },
      { kind: 'text', text: 'Budget 草稿' }, { kind: 'recall', targetSeq: '5' },
    ]
    const rows = payloads.map((payload, i) => message(String(i + 1), { ...envelope, ...payload }))
    const { messages } = projectTimeline(rows, 'a', 'd', '我')
    expect(searchMessages(messages, ' BUDGET ').map((entry) => entry.seq)).toEqual(['1', '2'])
    expect(searchMessages(messages, '咖啡馆').map((entry) => entry.seq)).toEqual(['3', '4'])
    expect(searchMessages(messages, '查询词')).toEqual([])
    expect(searchMessages(messages, '')).toBe(messages)
  })
})
