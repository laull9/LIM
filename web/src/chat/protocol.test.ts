import { afterEach, describe, expect, it, vi } from 'vitest'
import { fromBase64, LimClient, MAX_MEDIA_BYTES, packRecord, toBase64, unpackEventPage } from './protocol'
import type { EventHeader, SendRecord } from './protocol'

const generation = crypto.randomUUID()
const room = crypto.randomUUID()
const group = crypto.randomUUID()
const id = crypto.randomUUID()
const token = 'a'.repeat(64)
const signal = new AbortController().signal

afterEach(() => vi.unstubAllGlobals())

it('decodes Base64 byte-for-byte with browser padding and whitespace rules', () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i)
  expect(fromBase64(toBase64(bytes))).toEqual(bytes)
  expect(fromBase64(' YQ\n')).toEqual(Uint8Array.of(97))
  expect(fromBase64('')).toHaveLength(0)
  expect(() => fromBase64('A')).toThrow()
})

const base = {
  v: 1, type: 'event.message', profile: 'host', content_type: 'text/plain',
  recovery_generation: generation, conversation_id: room, conversation_seq: '1',
  account_id: crypto.randomUUID(), device_id: crypto.randomUUID(), client_message_id: id,
} satisfies EventHeader

function page(...records: ArrayBuffer[]) {
  const buffer = new ArrayBuffer(records.reduce((size, record) => size + 4 + record.byteLength, 0))
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  let offset = 0
  for (const record of records) {
    view.setUint32(offset, record.byteLength)
    bytes.set(new Uint8Array(record), offset + 4)
    offset += 4 + record.byteLength
  }
  return buffer
}

describe('binary HTTP framing', () => {
  it('round-trips Host, MLS and Commit records, preserving arbitrary payload bytes', () => {
    const mls = { ...base, conversation_seq: '2', profile: 'mls', content_type: 'mls',
      group_instance_id: group, epoch: '4' } satisfies EventHeader
    const commit = { ...mls, type: 'event.mls_commit', conversation_seq: '3',
      commit_intent: [[], [], [base.device_id], []] } satisfies EventHeader
    const payload = new Uint8Array([0, 1, 255])
    expect(unpackEventPage(page(...[base, mls, commit].map((header) => packRecord(header, payload)))))
      .toEqual([base, mls, commit].map((header) => ({ header, payload })))
    expect(unpackEventPage(new ArrayBuffer(0))).toEqual([])
    expect(unpackEventPage(page(packRecord(base, new Uint8Array(0))))[0].payload).toHaveLength(0)
  })

  it('rejects truncation, inconsistent lengths, malformed JSON and invalid profiles', () => {
    const buf = page(packRecord(base, new Uint8Array([1, 2])))
    for (const length of [1, 5, 8, buf.byteLength - 1]) {
      expect(() => unpackEventPage(buf.slice(0, length))).toThrow()
    }
    const bad = buf.slice(0)
    new DataView(bad).setUint32(4, 200_000)
    expect(() => unpackEventPage(bad)).toThrow()
    new Uint8Array(buf)[8] = 0xff
    expect(() => unpackEventPage(buf)).toThrow()
    expect(() => unpackEventPage(page(packRecord({ ...base, type: 'event.mls_commit' }, new Uint8Array([1]))))).toThrow()
    expect(() => unpackEventPage(page(packRecord({ ...base, commit_intent: [[], [], [], []] }, new Uint8Array([1]))))).toThrow()
  })

  it('checks continuity, recovery and binary send receipts', async () => {
    const signal = new AbortController().signal
    const client = new LimClient(token)
    const fetch = vi.fn<typeof globalThis.fetch>()
    vi.stubGlobal('fetch', fetch)
    try {
      const headers = {
        'Content-Type': 'application/vnd.lim.events', 'LIM-Generation': generation, 'LIM-Up-To': '1',
      }
      fetch.mockResolvedValueOnce(new Response(page(packRecord(base, new Uint8Array([7]))), { headers }))
      const result = await client.eventsBinary(generation, room, '0', '1', signal)
      expect(result.next_after).toBe('1')
      expect(new Headers(fetch.mock.calls[0][1]?.headers).get('LIM-Generation')).toBe(generation)

      fetch.mockResolvedValueOnce(new Response(page(packRecord({ ...base, conversation_seq: '2' }, new Uint8Array([7]))), { headers }))
      await expect(client.eventsBinary(generation, room, '0', undefined, signal)).rejects.toMatchObject({ kind: 'invalid_response' })
      fetch.mockResolvedValueOnce(new Response('', { headers: { ...headers, 'LIM-Generation': group } }))
      await expect(client.eventsBinary(generation, room, '0', undefined, signal)).rejects.toMatchObject({ kind: 'recovery_required' })

      const record: SendRecord = { v: 1, type: 'message.send', profile: 'host', content_type: 'text/plain',
        request_id: id, recovery_generation: generation, conversation_id: room, client_message_id: id }
      fetch.mockResolvedValueOnce(Response.json({ v: 1, type: 'message.accepted', recovery_generation: generation,
        conversation_id: room, conversation_seq: '1', request_id: id, replayed: false }))
      await expect(client.sendBinary(record, new Uint8Array([7]), signal)).resolves.toEqual({ seq: '1', replayed: false })
      expect(fetch.mock.calls[3][1]?.body).toEqual(packRecord(record, new Uint8Array([7])))
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

it('shares one token refresh between websocket and HTTP consumers and can refresh again', async () => {
  const renewal = vi.fn<() => Promise<string>>()
    .mockResolvedValueOnce('b'.repeat(64)).mockResolvedValueOnce('c'.repeat(64))
  const client = new LimClient(token, renewal)
  const signal = new AbortController().signal
  const [first, concurrent] = await Promise.all([
    client.refreshAccess(signal, token), client.refreshAccess(signal, token),
  ])
  expect(first).toBe('b'.repeat(64))
  expect(concurrent).toBe(first)
  expect(renewal).toHaveBeenCalledTimes(1)
  expect(await client.refreshAccess(signal, first)).toBe('c'.repeat(64))
  expect(renewal).toHaveBeenCalledTimes(2)
})

describe('address book RPC', () => {
  const peer = { account: crypto.randomUUID(), username: 'alice', display_name: 'Alice' }
  const contact = { ...peer, remark: '阿莉', group_tag: '朋友', starred: true, updated_at: 1 }
  const request = {
    request_id: crypto.randomUUID(), from_account: base.account_id, from_username: 'bob', from_display_name: 'Bob',
    to_account: peer.account, to_username: peer.username, to_display_name: peer.display_name,
    note: '你好', status: 'pending', created_at: 1, updated_at: 2,
  }
  const prefs = { direct_policy: 'everyone', call_policy: 'contacts_only' } as const
  const client = new LimClient(token)
  const signal = new AbortController().signal
  const fetch = vi.fn<typeof globalThis.fetch>()

  function rpc(result: unknown, error?: { code: number; message: string }) {
    fetch.mockImplementationOnce(async (path, options) => {
      expect(path).toBe('/rpc')
      expect(new Headers(options?.headers).get('Authorization')).toBe(`Bearer ${token}`)
      const { id } = JSON.parse(String(options?.body))
      return Response.json({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) })
    })
  }

  const cases = [
    { method: 'contact.list', call: () => client.listContacts(generation, signal),
      params: {}, valid: { contacts: [contact, peer] }, invalid: { contacts: [{ ...contact, starred: 1 }] } },
    { method: 'contact.update', call: () => client.updateContact(generation, peer.account, { remark: '', starred: false }, signal),
      params: { account_id: peer.account, remark: '', starred: false }, valid: { contact },
      invalid: { contact: { ...contact, updated_at: -1 } } },
    { method: 'contact.request.send', call: () => client.sendContactRequest(generation, peer.account, '你好', signal),
      params: { account_id: peer.account, note: '你好' }, valid: { request, auto_accepted: false },
      invalid: { request, auto_accepted: 1 } },
    { method: 'contact.request.list', call: () => client.listContactRequests(generation, signal),
      params: {}, valid: { incoming: [], outgoing: [request] },
      invalid: { incoming: [], outgoing: [{ ...request, status: 'unknown' }] } },
    { method: 'contact.request.respond', call: () => client.respondContactRequest(generation, request.request_id, 'accept', signal),
      params: { request_id: request.request_id, action: 'accept' }, valid: { request: { ...request, status: 'accepted' }, contact },
      invalid: { request: { ...request, from_account: 'alice' }, contact } },
    { method: 'contact.block', call: () => client.blockContact(generation, peer.account, signal),
      params: { account_id: peer.account }, valid: { ok: true }, invalid: { ok: false } },
    { method: 'contact.unblock', call: () => client.unblockContact(generation, peer.account, signal),
      params: { account_id: peer.account }, valid: { ok: true }, invalid: { ok: 'yes' } },
    { method: 'contact.blocks', call: () => client.listBlocks(generation, signal),
      params: {}, valid: { blocks: [peer] }, invalid: { blocks: [peer.account] } },
    { method: 'account.prefs.get', call: () => client.getAccountPrefs(generation, signal),
      params: {}, valid: prefs, invalid: { ...prefs, direct_policy: 'nobody' } },
    { method: 'account.prefs.set', call: () => client.setAccountPrefs(generation, { call_policy: 'nobody' }, signal),
      params: { call_policy: 'nobody' }, valid: { ...prefs, call_policy: 'nobody' },
      invalid: { ...prefs, call_policy: true } },
  ]

  it.each(cases)('$method sends the frozen parameters and rejects malformed replies', async ({ method, call, params, valid, invalid }) => {
    vi.stubGlobal('fetch', fetch)
    fetch.mockClear()
    try {
      rpc(valid)
      await expect(call()).resolves.toEqual(valid)
      const envelope = JSON.parse(String(fetch.mock.calls[0][1]?.body))
      expect(envelope).toMatchObject({ jsonrpc: '2.0', method })
      expect(envelope.params).toEqual({ generation, ...params })
      rpc(invalid)
      await expect(call()).rejects.toMatchObject({ kind: 'invalid_response' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('handles legacy capabilities and validates UTF-8 edit limits before the request', async () => {
    vi.stubGlobal('fetch', fetch)
    fetch.mockClear()
    const missing = { code: -32601, message: 'Method not found' }
    try {
      const reads = [
        () => client.listContactRequests(generation, signal),
        () => client.listBlocks(generation, signal),
        () => client.getAccountPrefs(generation, signal),
      ]
      for (const read of reads) {
        rpc(undefined, missing)
        await expect(read()).resolves.toBeNull()
      }
      rpc(undefined, missing)
      await expect(client.sendContactRequest(generation, peer.account, undefined, signal))
        .rejects.toMatchObject({ kind: 'unsupported_rpc' })
      expect(() => client.updateContact(generation, peer.account, { remark: '潮'.repeat(17) }, signal))
        .toThrow(expect.objectContaining({ kind: 'invalid_argument' }))
      expect(() => client.sendContactRequest(generation, peer.account, '潮'.repeat(54), signal))
        .toThrow(expect.objectContaining({ kind: 'invalid_argument' }))
      expect(fetch).toHaveBeenCalledTimes(4)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('requests ICE configuration with session headers and handles a legacy 404', async () => {
    vi.stubGlobal('fetch', fetch)
    fetch.mockClear()
    try {
      const ice_servers = [{ urls: 'stun:example.test' }, { urls: ['turn:example.test'], username: 'ephemeral', credential: 'secret' }]
      fetch.mockResolvedValueOnce(Response.json({ ice_servers, ttl_seconds: 600 }))
      await expect(client.iceServers(generation, signal)).resolves.toEqual(ice_servers)
      expect(fetch.mock.calls[0][0]).toBe('/v1/rtc/ice-servers')
      const headers = new Headers(fetch.mock.calls[0][1]?.headers)
      expect(headers.get('Authorization')).toBe(`Bearer ${token}`)
      expect(headers.get('LIM-Generation')).toBe(generation)
      await expect(client.iceServers(generation, signal)).resolves.toEqual(ice_servers)
      expect(fetch).toHaveBeenCalledOnce()
      const nextGeneration = crypto.randomUUID()
      fetch.mockResolvedValueOnce(Response.json({ code: 'not_found' }, { status: 404 }))
      await expect(client.iceServers(nextGeneration, signal)).resolves.toEqual([])
      fetch.mockResolvedValueOnce(Response.json({ ice_servers: [{ urls: [] }], ttl_seconds: 600 }))
      await expect(client.iceServers(nextGeneration, signal)).rejects.toMatchObject({ kind: 'invalid_response' })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('media transfers', () => {
  it('reuses the upload ID and sends only missing chunks after an interrupted upload', async () => {
    const client = new LimClient(token)
    const room = crypto.randomUUID()
    const id = crypto.randomUUID()
    const blob = new Blob([new Uint8Array(800 * 1024)])
    const signal = new AbortController().signal
    const retried: number[] = []
    let resumed = false
    const network = vi.fn<typeof globalThis.fetch>(async (url, options) => {
      const path = String(url)
      const chunk = /\/chunks\/(\d+)$/.exec(path)
      if (chunk) {
        const index = Number(chunk[1])
        if (resumed) retried.push(index)
        if (!resumed && index !== 0) return Response.json({ code: 'invalid_argument' }, { status: 400 })
        return new Response()
      }
      if (path.endsWith('/complete')) {
        return Response.json({ media_id: id, conversation_id: room, mime_type: 'video/mp4',
          filename: 'clip.mp4', size: blob.size })
      }
      if (path.endsWith(`/${id}`) && options?.method === undefined) {
        return Response.json({ complete: false, received: [0] })
      }
      return Response.json({ media_id: id, chunk_size: 384 * 1024, max_bytes: MAX_MEDIA_BYTES, resume: true })
    })
    vi.stubGlobal('fetch', network)
    try {
      const upload = () => client.uploadMedia(generation, room, blob, 'clip.mp4', 'video/mp4', signal)
      await expect(upload()).rejects.toMatchObject({ kind: 'invalid_argument' })
      resumed = true
      await expect(upload()).resolves.toMatchObject({ media_id: id, size: blob.size })
      expect(retried.sort()).toEqual([1, 2])
      expect(network.mock.calls.filter(([url]) => String(url).endsWith('/media-uploads'))).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  const chunkSize = 2 * 1024 * 1024
  const client = new LimClient(token)
  const mime = 'audio/ogg'

  function partial(range: string, bytes: ArrayBuffer) {
    return new Response(bytes, { status: 206, headers: { 'Content-Range': range, 'Content-Type': mime } })
  }

  it('downloads 13 MiB in sequential 2 MiB ranges and preserves the bytes and MIME type', async () => {
    const media = new Uint8Array(13 * 1024 * 1024)
    for (let i = 0; i < media.length; i++) media[i] = (i ^ (i >>> 16)) & 255
    const fetch = vi.fn<typeof globalThis.fetch>(async (_path, options) => {
      const headers = new Headers(options?.headers)
      expect(headers.get('LIM-Generation')).toBe(generation)
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') ?? '')
      if (!match) throw new Error('Expected a bounded range')
      const start = Number(match[1])
      const end = Math.min(Number(match[2]), media.length - 1)
      return partial(`bytes ${start}-${end}/${media.length}`, media.buffer.slice(start, end + 1))
    })
    vi.stubGlobal('fetch', fetch)
    const blob = await client.fetchMedia(generation, room, id, signal)
    expect(blob.type).toBe(mime)
    expect(new Uint8Array(await blob.arrayBuffer()).every((value, index) => value === media[index])).toBe(true)
    expect(blob.size).toBe(media.length)
    expect(fetch.mock.calls.map(([, options]) => new Headers(options?.headers).get('Range'))).toEqual([
      'bytes=0-2097151', 'bytes=2097152-4194303', 'bytes=4194304-6291455', 'bytes=6291456-8388607',
      'bytes=8388608-10485759', 'bytes=10485760-12582911', 'bytes=12582912-13631487',
    ])
  })

  it('accepts the first response as a full object when the server ignores Range', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('audio', { headers: { 'Content-Type': mime } }))
    vi.stubGlobal('fetch', fetch)
    const blob = await client.fetchMedia(generation, room, id, signal)
    expect(blob.type).toBe(mime)
    expect(await blob.text()).toBe('audio')
    expect(fetch).toHaveBeenCalledOnce()
  })

  it.each([
    ['garbled Content-Range', 'bytes 0-1/*', 2],
    ['wrong offset', 'bytes 1-1/2', 1],
    ['reversed range', 'bytes 0--1/2', 1],
    ['short range before the final chunk', 'bytes 0-0/2', 1],
    ['end outside the object', 'bytes 0-2/2', 3],
    ['empty object', 'bytes 0-0/0', 1],
    ['oversized object', `bytes 0-1/${MAX_MEDIA_BYTES + 1}`, 2],
    ['body shorter than stated', 'bytes 0-1/2', 1],
  ])('rejects %s', async (_case, range, count) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(partial(range, new ArrayBuffer(count))))
    await expect(client.fetchMedia(generation, room, id, signal)).rejects.toMatchObject({ kind: 'invalid_response' })
  })

  it.each(['changed total', 'full response after the first chunk'])('rejects %s', async (failure) => {
    const total = chunkSize + 2
    const fetch = vi.fn()
      .mockResolvedValueOnce(partial(`bytes 0-${chunkSize - 1}/${total}`, new ArrayBuffer(chunkSize)))
      .mockResolvedValueOnce(failure === 'changed total'
        ? partial(`bytes ${chunkSize}-${total - 1}/${total + 1}`, new ArrayBuffer(2))
        : new Response(new ArrayBuffer(total)))
    vi.stubGlobal('fetch', fetch)
    await expect(client.fetchMedia(generation, room, id, signal)).rejects.toMatchObject({ kind: 'invalid_response' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe('structured errors', () => {
  it.each([
    [401, { code: 'device_revoked' }, 'device_revoked', false, undefined],
    [429, { code: 'rate_limited', retryable: true, sequence: '128' }, 'rate_limited', true, '128'],
    [503, { code: 'temporarily_unavailable' }, 'temporarily_unavailable', false, undefined],
    [409, { code: 'rekey_required' }, 'rekey_required', false, undefined],
    [409, { code: 'epoch_conflict', retryable: true }, 'epoch_conflict', true, undefined],
  ])('preserves the structured HTTP error at status %i', async (status, body, kind, retryable, sequence) => {
    const fetch = vi.fn().mockResolvedValue(Response.json(body, { status }))
    const refresh = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await expect(new LimClient(token, refresh).identify(signal)).rejects.toMatchObject({ kind, retryable, sequence })
    expect(fetch).toHaveBeenCalledOnce()
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each([
    [401, 'unauthenticated', false], [413, 'payload_too_large', false], [429, 'rate_limited', true],
    [503, 'overloaded', true], [500, 'temporarily_unavailable', true],
  ])('falls back to the HTTP status %i for unstructured errors', async (status, kind, retryable) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('proxy error', { status })))
    await expect(new LimClient(token).identify(signal)).rejects.toMatchObject({ kind, retryable })
  })

  it.each([
    [-32001, 'unauthenticated'], [-32602, 'invalid_argument'], [-32600, 'invalid_argument'],
    [-32013, 'payload_too_large'], [-32029, 'overloaded'], [-32053, 'temporarily_unavailable'],
    [-32601, 'unsupported_rpc'], [-32000, 'rpc_error'],
  ])('maps bare JSON-RPC code %i', async (code, kind) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      jsonrpc: '2.0', id: null, error: { code, message: 'Request failed' },
    })))
    await expect(new LimClient(token).identify(signal)).rejects.toMatchObject({ kind })
  })

  it('keeps a JSON-RPC error name and its details ahead of the numeric mapping', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      jsonrpc: '2.0', id: null,
      error: { code: -32001, message: 'Request failed', data: { name: 'device_revoked', retryable: false, sequence: '7' } },
    })))
    await expect(new LimClient(token).identify(signal)).rejects.toMatchObject({
      kind: 'device_revoked', retryable: false, sequence: '7',
    })
  })
})
