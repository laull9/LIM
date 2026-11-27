import { describe, expect, it } from 'vitest'
import { encryptMediaBlob } from './encrypted-media'
import { contactName, roomTitle, senderLabel } from './naming'
import { hasEncryptedAttachments, parseRichMessage, projectTimeline, summarizeContent } from './rich-message'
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
