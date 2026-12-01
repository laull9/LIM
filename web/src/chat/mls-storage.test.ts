import 'fake-indexeddb/auto'
import { encodeMlsMessage } from 'ts-mls'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MlsClient } from './mls'
import * as mlsCrypto from './mls-crypto'
import { fromBase64, LimClient, LimError, toBase64 } from './protocol'
import type { BinaryEvent, Conversation, ConversationRequest, EventHeader, Identity, PublishedIdentity } from './protocol'
import {
  acknowledge, alignWelcome, clearCachedChats, db, directoryScope, enqueue, openRoom, position, readMlsTitles,
  readTimeline, roomKey, saveEvents, trustScope,
} from './storage'
import { synchronizeRoom } from './sync'

const uuid = () => crypto.randomUUID()
const generation = uuid()
const alice = { generation, account: uuid(), device: uuid() }
const bob = { generation, account: uuid(), device: uuid() }
const carol = { generation, account: uuid(), device: uuid() }
const room = uuid()
const signal = new AbortController().signal

function fixture(actors = [alice, bob]) {
  const identities = new Map<string, Map<string, PublishedIdentity>>()
  const revoked = new Set<string>()
  const packages: { id: string; account_id: string; device_id: string; cipher_suite: number; package_base64: string }[] = []
  const storage = new Map<string, { epoch: string; join_seq: string; group_instance_id: string; welcome_base64: string }>()
  const members = actors.map(({ account }, index) => ({
    account, username: ['alice', 'bob', 'carol'][index], display_name: ['Alice', 'Bob', 'Carol'][index],
  }))

  function create(request: ConversationRequest): Conversation {
    expect(request).not.toHaveProperty('title')
    const group_instance_id = request.group_instance_id!
    for (const entry of request.welcomes ?? []) {
      storage.set(entry.device_id, { ...entry, group_instance_id, epoch: '0', join_seq: '0' })
    }
    return { conversation_id: room, after: '0', last_seq: '0', profile: 'mls', group_instance_id, epoch: '0', members,
      kind: request.account_ids.length > 1 ? 'group' : 'direct' }
  }

  function connect(actor: Identity) {
    const client = new LimClient('a'.repeat(64))
    vi.spyOn(client, 'accountIdentity').mockImplementation(async (_generation, account) => {
      const records = identities.get(account)
      const first = records?.values().next().value
      if (!records || !first) throw new LimError('identity_not_found')
      return {
        account_id: account, identity_pub_base64: first.identity_pub_base64,
        devices: Array.from(records, ([device_id, record]) => ({ ...record, device_id, revoked: revoked.has(device_id) })),
      }
    })
    vi.spyOn(client, 'registerIdentity').mockImplementation(async (_generation, record) => {
      const records = identities.get(actor.account) ?? new Map<string, PublishedIdentity>()
      records.set(actor.device, record)
      identities.set(actor.account, records)
      return { ok: true }
    })
    vi.spyOn(client, 'uploadKeyPackages').mockImplementation(async (_generation, rows) => {
      for (const row of rows) {
        if (!packages.some((pkg) => pkg.id === row.id)) packages.push({ ...row, account_id: actor.account, device_id: actor.device })
      }
      return { uploaded: rows.length, available: packages.filter((pkg) => pkg.device_id === actor.device).length }
    })
    vi.spyOn(client, 'claimKeyPackages').mockImplementation(async (_generation, accounts) => {
      const selected = []
      for (const account of accounts) {
        const index = packages.findIndex((pkg) => pkg.account_id === account && pkg.device_id !== actor.device)
        if (index >= 0) selected.push(...packages.splice(index, 1))
      }
      return { packages: selected }
    })
    vi.spyOn(client, 'createConversation').mockImplementation(async (_generation, request) => create(request))
    vi.spyOn(client, 'welcomes').mockImplementation(async () => {
      const welcome = storage.get(actor.device)
      return { welcomes: welcome ? [welcome] : [] }
    })
    return client
  }

  return { connect, create, identities, packages, revoked, welcomes: storage }
}

beforeEach(async () => {
  vi.stubGlobal('navigator', { locks: { request: (_: string, operation: () => Promise<unknown>) => operation() } })
  await db.delete()
  await db.open()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('MLS persistence and identity', () => {
  it('indexes older private packages and decodes the Welcome once when its key is last', async () => {
    const { connect, packages, welcomes } = fixture()
    const recipient = new MlsClient(connect(bob), bob)
    await recipient.initialize(signal)
    const key = trustScope(bob)
    const local = (await db.mlsIdentities.get(key))!
    for (const pkg of Object.values(local.packages)) delete pkg.keyPackageRef
    const damagedId = Object.keys(local.packages)[0]
    local.packages[damagedId].publicBytes = new Uint8Array(0)
    await db.mlsIdentities.put(local)
    packages.reverse()
    const selected = packages[0].id
    expect(Object.keys(local.packages).at(-1)).toBe(selected)
    const group = await new MlsClient(connect(alice), alice).create([bob.account], '群名', signal)
    const wire = welcomes.get(bob.device)!.welcome_base64
    const decode = vi.spyOn(globalThis, 'atob')
    const join = vi.spyOn(mlsCrypto, 'acceptWelcome')
    await expect(recipient.ensureGroup(group, signal)).resolves.toMatchObject({ title: '群名' })
    await recipient.ensureGroup(group, signal)
    expect(decode.mock.calls.filter(([value]) => value === wire)).toHaveLength(1)
    expect(join).toHaveBeenCalledOnce()
    const remaining = (await db.mlsIdentities.get(key))!.packages
    expect(Object.keys(remaining).sort()).toEqual(Object.keys(local.packages).filter((id) => id !== selected).sort())
    expect(remaining[damagedId].keyPackageRef).toBeUndefined()
    const indexed = Object.entries(remaining).filter(([id]) => id !== damagedId)
    expect(indexed.every(([, pkg]) => pkg.keyPackageRef?.length === 44)).toBe(true)
  })

  it('keeps device data erased when it is cleared while older packages are being indexed', async () => {
    const { connect } = fixture()
    const recipient = new MlsClient(connect(bob), bob)
    await recipient.initialize(signal)
    const group = await new MlsClient(connect(alice), alice).create([bob.account], undefined, signal)
    const key = trustScope(bob)
    const local = (await db.mlsIdentities.get(key))!
    for (const pkg of Object.values(local.packages)) delete pkg.keyPackageRef
    await db.mlsIdentities.put(local)
    const derive = mlsCrypto.keyPackageReference
    vi.spyOn(mlsCrypto, 'keyPackageReference').mockImplementationOnce(async (pkg) => {
      await clearCachedChats(bob)
      return derive(pkg)
    })
    await expect(recipient.ensureGroup(group, signal)).rejects.toMatchObject({ kind: 'mls_state_unavailable' })
    expect(await db.mlsIdentities.get(key)).toBeUndefined()
    expect(await db.mlsGroups.get(roomKey(bob, room))).toBeUndefined()
  })

  it('keeps a cleared device identity erased when the server acknowledges its key packages', async () => {
    const { connect } = fixture()
    const client = connect(bob)
    const upload = vi.mocked(client.uploadKeyPackages)
    upload.mockImplementation(async (_, rows) => {
      if (rows.length) await clearCachedChats(bob)
      return { uploaded: rows.length, available: rows.length }
    })
    const recipient = new MlsClient(client, bob)
    await expect(recipient.initialize(signal)).rejects.toMatchObject({ kind: 'mls_state_unavailable' })
    expect(upload.mock.calls.at(-1)?.[1]).toHaveLength(8)
    expect(await db.mlsIdentities.get(trustScope(bob))).toBeUndefined()
  })

  it('consumes a package only after the addressed Welcome authenticates with the configured suite', async () => {
    const { connect, welcomes } = fixture()
    const recipient = new MlsClient(connect(bob), bob)
    await recipient.initialize(signal)
    const group = await new MlsClient(connect(alice), alice).create([bob.account], '群名', signal)
    const delivery = welcomes.get(bob.device)!
    const original = delivery.welcome_base64
    const welcome = mlsCrypto.readWelcome(fromBase64(original))
    const encode = (value: typeof welcome) => toBase64(encodeMlsMessage({
      version: 'mls10', wireformat: 'mls_welcome', welcome: value,
    }))
    const join = vi.spyOn(mlsCrypto, 'acceptWelcome')
    delivery.welcome_base64 = encode({ ...welcome, cipherSuite: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519' })
    await expect(recipient.ensureGroup(group, signal)).rejects.toMatchObject({ kind: 'mls_invalid_event' })
    delivery.welcome_base64 = encode({ ...welcome, secrets: [] })
    await expect(recipient.ensureGroup(group, signal)).rejects.toMatchObject({ kind: 'mls_state_unavailable' })
    expect(join).not.toHaveBeenCalled()

    const damaged = fromBase64(original)
    damaged[damaged.length - 1] ^= 1
    delivery.welcome_base64 = toBase64(damaged)
    await expect(recipient.ensureGroup(group, signal)).rejects.toMatchObject({ kind: 'mls_invalid_event' })
    expect(join).toHaveBeenCalledOnce()
    expect(await db.mlsGroups.get(roomKey(bob, room))).toBeUndefined()
    expect(await db.mlsTitles.get(roomKey(bob, room))).toBeUndefined()
    expect(Object.keys((await db.mlsIdentities.get(trustScope(bob)))!.packages)).toHaveLength(8)
    delivery.welcome_base64 = original
    await expect(recipient.ensureGroup(group, signal)).resolves.toMatchObject({ title: '群名' })
  })

  it('keeps the Welcome available until a changed account root has been verified', async () => {
    const { connect, identities } = fixture()
    await new MlsClient(connect(alice), alice).initialize(signal)
    const recipient = new MlsClient(connect(bob), bob)
    await recipient.initialize(signal)
    const first = await recipient.observeContact(alice.account, signal)
    await recipient.verify(alice.account, first.fingerprint, signal)

    identities.delete(alice.account)
    const replacement = { ...alice, device: uuid() }
    const group = await new MlsClient(connect(replacement), replacement).create([bob.account], '新邀请', signal)
    await expect(recipient.ensureGroup(group, signal)).rejects.toMatchObject({ kind: 'identity_changed' })
    const contact = (await db.trustedContacts.get(first.key))!
    expect(contact.state).toBe('changed')
    expect(await db.mlsGroups.get(roomKey(bob, room))).toBeUndefined()
    expect(await db.mlsTitles.get(roomKey(bob, room))).toBeUndefined()
    expect(Object.keys((await db.mlsIdentities.get(trustScope(bob)))!.packages)).toHaveLength(8)
    await recipient.verify(alice.account, contact.fingerprint, signal)
    await expect(recipient.ensureGroup(group, signal)).resolves.toMatchObject({ title: '新邀请' })
  })

  it('rechecks the observed fingerprint atomically if another tab verifies a new root during a join', async () => {
    const { connect } = fixture()
    const recipient = new MlsClient(connect(bob), bob)
    await recipient.initialize(signal)
    const group = await new MlsClient(connect(alice), alice).create([bob.account], '群名', signal)
    const observed = await recipient.observeContact(alice.account, signal)
    const other = await recipient.enrollmentStatus()
    const accept = mlsCrypto.acceptWelcome
    vi.spyOn(mlsCrypto, 'acceptWelcome').mockImplementationOnce(async (...args) => {
      const joined = await accept(...args)
      await db.trustedContacts.put({ ...observed, fingerprint: other.fingerprint, state: 'verified' })
      return joined
    })
    await expect(recipient.ensureGroup(group, signal)).rejects.toMatchObject({ kind: 'identity_changed' })
    expect(await db.mlsGroups.get(roomKey(bob, room))).toBeUndefined()
    expect(await db.mlsTitles.get(roomKey(bob, room))).toBeUndefined()
    expect(Object.keys((await db.mlsIdentities.get(trustScope(bob)))!.packages)).toHaveLength(8)
  })

  it('posts the default three-account MLS group without a plaintext title and joins with the Welcome title', async () => {
    const { connect, create } = fixture([alice, bob, carol])
    const client = connect(alice)
    vi.mocked(client.createConversation).mockRestore()
    const title = '三人私密群名'
    const fetch = vi.fn<typeof globalThis.fetch>(async (path, options) => {
      expect(path).toBe('/v1/conversations')
      const json = String(options?.body)
      expect(json).not.toContain(title)
      const request = JSON.parse(json) as ConversationRequest
      expect(request.profile).toBe('mls')
      expect(request.welcomes).toHaveLength(2)
      return Response.json(create(request))
    })
    vi.stubGlobal('fetch', fetch)
    const members = [bob, carol].map((identity) => new MlsClient(connect(identity), identity))
    await Promise.all(members.map((member) => member.initialize(signal)))
    const conversation = await new MlsClient(client, alice).create([bob.account, carol.account], title, signal)
    expect(conversation.kind).toBe('group')
    expect(conversation.title).toBeUndefined()
    expect(fetch).toHaveBeenCalledOnce()
    for (const [member, identity] of [[members[0], bob], [members[1], carol]] as const) {
      expect(await member.ensureGroup(conversation, signal)).toMatchObject({ title })
      expect(await readMlsTitles(directoryScope(identity))).toEqual({ [room]: title })
    }
  })

  it('catches up a removal Commit after catalog unfreeze and resumes sending at the confirmed epoch', async () => {
    const { connect, revoked } = fixture([alice, bob, carol])
    const aliceClient = connect(alice)
    const carolClient = connect(carol)
    const a = new MlsClient(aliceClient, alice)
    const c = new MlsClient(carolClient, carol)
    await Promise.all([new MlsClient(connect(bob), bob).initialize(signal), c.initialize(signal)])
    const conversation = await a.create([bob.account, carol.account], '换钥群', signal)
    const aRoom = roomKey(alice, room)
    const cRoom = roomKey(carol, room)
    await openRoom(aRoom, conversation)
    await openRoom(cRoom, conversation)
    await alignWelcome(cRoom, await c.ensureGroup(conversation, signal))
    revoked.add(bob.device)
    const frozen = { ...conversation, rekey_required: true }
    await enqueue(cRoom, '设备撤销后继续聊天', 'text/plain', 'mls')
    const [pending] = (await readTimeline(cRoom)).pending
    await expect(c.prepare(frozen, pending, signal)).rejects.toMatchObject({ kind: 'rekey_required' })

    const receipt = { seq: '1', epoch: '1', rekey_required: false, replayed: false }
    const service = vi.spyOn(aliceClient, 'commit').mockResolvedValue(receipt)
    await expect(a.rotate(frozen, signal, true)).resolves.toBe(true)
    const staged = service.mock.calls[0][2]
    expect(staged.remove_device_ids).toEqual([bob.device])
    const header: EventHeader = {
      v: 1, type: 'event.mls_commit', recovery_generation: generation, conversation_id: room,
      conversation_seq: receipt.seq, account_id: alice.account, device_id: alice.device,
      client_message_id: staged.client_message_id, profile: 'mls', content_type: 'mls',
      group_instance_id: conversation.group_instance_id, epoch: '0',
    }
    vi.spyOn(carolClient, 'eventsBinary').mockResolvedValue({
      events: [{ header, payload: fromBase64(staged.commit_base64) }], next_after: '1', up_to: '1',
    })
    const unfrozen = { ...frozen, epoch: receipt.epoch, last_seq: receipt.seq, rekey_required: receipt.rekey_required }
    const status = vi.fn()
    await synchronizeRoom({ client: carolClient, identity: carol, conversation: unfrozen, room: cRoom, mls: c },
      signal, status, vi.fn(), true)
    expect(status).toHaveBeenCalledExactlyOnceWith({ state: 'online' })
    expect(await db.mlsGroups.get(cRoom)).toMatchObject({ epoch: receipt.epoch, seq: receipt.seq })
    const send = vi.spyOn(carolClient, 'sendBinary').mockResolvedValue({ seq: '2', replayed: false })
    await expect(c.send(unfrozen, pending, signal, async () => {})).resolves.toMatchObject({ seq: '2' })
    expect(send.mock.calls[0][0]).toMatchObject({ profile: 'mls', epoch: receipt.epoch })
  })
  it('reuses durable ciphertext after a lost response and advances each cursor atomically', async () => {
    const { connect } = fixture()
    const client = connect(alice)
    const a = new MlsClient(client, alice)
    const b = new MlsClient(connect(bob), bob)
    await b.initialize(signal)
    const conversation = await a.create([bob.account], '加密群名', signal)
    const aRoom = roomKey(alice, room)
    const bRoom = roomKey(bob, room)
    await openRoom(aRoom, conversation)
    await openRoom(bRoom, conversation)
    const joined = await b.ensureGroup(conversation, signal)
    expect(joined).toMatchObject({ title: '加密群名', epoch: '0' })
    expect(Object.keys((await db.mlsIdentities.get(trustScope(bob)))!.packages)).toHaveLength(7)

    await enqueue(aRoom, '断线后只重放已存密文', 'text/plain', 'mls')
    const [item] = (await readTimeline(aRoom)).pending
    const send = vi.spyOn(client, 'sendBinary').mockRejectedValueOnce(new LimError('network', true))
      .mockResolvedValueOnce({ seq: '1', replayed: true })
    const reconcile = async () => {}
    await expect(a.send(conversation, item, signal, reconcile)).rejects.toMatchObject({ kind: 'network' })
    const sealed = (await db.outbox.get(item.id))!.encrypted!
    const advanced = (await db.mlsGroups.get(aRoom))!
    const resumed = new MlsClient(client, alice)
    await expect(resumed.send(conversation, item, signal, reconcile)).resolves.toEqual({ seq: '1', replayed: true })
    expect(send.mock.calls[0][0]).toEqual(send.mock.calls[1][0])
    expect(send.mock.calls[0][1]).toEqual(send.mock.calls[1][1])
    expect((await db.mlsGroups.get(aRoom))?.revision).toBe(advanced.revision)
    await acknowledge(aRoom, item.id, '1')

    const header: EventHeader = {
      v: 1, type: 'event.message', recovery_generation: generation, conversation_id: room,
      conversation_seq: '1', account_id: alice.account, device_id: alice.device,
      client_message_id: item.id, profile: 'mls', content_type: 'mls',
      group_instance_id: conversation.group_instance_id, epoch: '0',
    }
    const events: BinaryEvent[] = [{ header, payload: sealed.bytes }]
    for (const [key, device] of [[aRoom, resumed], [bRoom, b]] as const) {
      const initial = (await position(key))!
      const before = (await db.mlsGroups.get(key))!
      const next = await device.apply(conversation, before, events, signal)
      expect(await saveEvents(key, initial, [], '1', 'forward', next.decoded, next)).toBe(true)
      expect(await saveEvents(key, initial, [], '1', 'forward', next.decoded, next)).toBe(false)
      expect((await db.mlsGroups.get(key))?.seq).toBe('1')
      const timeline = await readTimeline(key)
      expect(timeline.cursor?.after).toBe('1')
      expect(timeline.messages[0].text).toBe(item.text)
      expect(timeline.pending).toEqual([])
    }
  })

  it('catches up on an epoch conflict and only then seals a new record under the same message ID', async () => {
    const { connect } = fixture()
    const aliceClient = connect(alice)
    const bobClient = connect(bob)
    const a = new MlsClient(aliceClient, alice)
    const b = new MlsClient(bobClient, bob)
    await b.initialize(signal)
    const conversation = await a.create([bob.account], undefined, signal)
    const aRoom = roomKey(alice, room)
    const bRoom = roomKey(bob, room)
    await openRoom(aRoom, conversation)
    await openRoom(bRoom, conversation)
    await b.ensureGroup(conversation, signal)
    await enqueue(aRoom, '重试换钥冲突', 'text/plain', 'mls')
    const [item] = (await readTimeline(aRoom)).pending
    const beforeRotation = await a.prepare(conversation, item, signal)
    expect(beforeRotation?.epoch).toBe('0')

    const service = vi.spyOn(bobClient, 'commit').mockResolvedValue({ seq: '1', epoch: '1', rekey_required: false, replayed: false })
    await expect(b.rotate(conversation, signal, true)).resolves.toBe(true)
    const staged = service.mock.calls[0][2]
    const payload = fromBase64(staged.commit_base64)
    const header: EventHeader = {
      v: 1, type: 'event.mls_commit', recovery_generation: generation, conversation_id: room,
      conversation_seq: '1', account_id: bob.account, device_id: bob.device,
      client_message_id: staged.client_message_id, profile: 'mls', content_type: 'mls',
      group_instance_id: conversation.group_instance_id, epoch: '0',
    }
    expect((await db.mlsGroups.get(bRoom))?.epoch).toBe('0')
    const orderedUpdate = async (device: MlsClient, key: string) => {
      const cursor = (await position(key))!
      const before = (await db.mlsGroups.get(key))!
      const next = await device.apply(conversation, before, [{ header, payload }], signal)
      expect(await saveEvents(key, cursor, [], '1', 'forward', next.decoded, next)).toBe(true)
    }
    await orderedUpdate(b, bRoom)
    const send = vi.spyOn(aliceClient, 'sendBinary').mockRejectedValueOnce(new LimError('epoch_conflict'))
      .mockResolvedValueOnce({ seq: '2', replayed: false })
    await expect(a.send(conversation, item, signal, () => orderedUpdate(a, aRoom)))
      .rejects.toMatchObject({ kind: 'epoch_conflict', retryable: true })
    expect((await db.outbox.get(item.id))?.encrypted).toBeUndefined()
    await expect(a.send(conversation, item, signal, async () => {})).resolves.toEqual({ seq: '2', replayed: false })
    expect(send.mock.calls[0][0]).toMatchObject({ epoch: '0', client_message_id: item.id })
    expect(send.mock.calls[1][0]).toMatchObject({ epoch: '1', client_message_id: item.id })
    expect(send.mock.calls[0][1]).not.toEqual(send.mock.calls[1][1])
    expect((await db.mlsGroups.get(aRoom))?.epoch).toBe('1')
  })

  it('enrolls an already authorized device into an existing group using Commit and Welcome', async () => {
    const { connect, welcomes } = fixture()
    const aliceClient = connect(alice)
    const bobClient = connect(bob)
    const a = new MlsClient(aliceClient, alice)
    const b = new MlsClient(bobClient, bob)
    await b.initialize(signal)
    const conversation = await a.create([bob.account], '设备加入', signal)
    const aRoom = roomKey(alice, room)
    const bRoom = roomKey(bob, room)
    await openRoom(aRoom, conversation)
    await openRoom(bRoom, conversation)
    await b.ensureGroup(conversation, signal)

    const second = { ...bob, device: uuid() }
    const device = new MlsClient(connect(second), second)
    const code = await device.enrollmentCode()
    vi.spyOn(bobClient, 'listDevices').mockResolvedValue({ devices: [{
      device_id: second.device, name: 'Bob 2', created_at: 0, last_seen: 0, revoked: false,
    }] })
    await device.importAuthorization(await b.authorizeDevice(code, signal), signal)
    const commit = vi.spyOn(bobClient, 'commit').mockImplementation(async (_generation, _room, request) => {
      for (const entry of request.welcomes ?? []) welcomes.set(entry.device_id,
        { ...entry, group_instance_id: request.group_instance_id, epoch: '1', join_seq: '1' })
      return { seq: '1', epoch: '1', rekey_required: false, replayed: false }
    })
    await expect(b.rotate(conversation, signal, true, true)).resolves.toBe(true)
    const request = commit.mock.calls[0][2]
    expect(request.welcomes?.map((entry) => entry.device_id)).toEqual([second.device])
    const secondRoom = roomKey(second, room)
    const current = { ...conversation, last_seq: '1', epoch: '1' }
    await openRoom(secondRoom, current)
    const added = await device.ensureGroup(current, signal)
    await alignWelcome(secondRoom, added)
    expect(added).toMatchObject({ epoch: '1', title: '设备加入', seq: '1' })
    expect(await position(secondRoom)).toMatchObject({ floor: '1', after: '1' })
    const event: BinaryEvent = { header: {
      v: 1, type: 'event.mls_commit', recovery_generation: generation, conversation_id: room,
      conversation_seq: '1', account_id: bob.account, device_id: bob.device,
      client_message_id: request.client_message_id, profile: 'mls', content_type: 'mls',
      group_instance_id: request.group_instance_id, epoch: '0',
    }, payload: fromBase64(request.commit_base64) }
    const result = await a.apply(current, (await db.mlsGroups.get(aRoom))!, [event], signal)
    expect(result.after.epoch).toBe('1')
    expect(result.decoded).toEqual([])
  })

  it('keeps the account root pinned, rejects unauthenticated enrollment, and blocks changed-contact sends', async () => {
    const { connect, identities } = fixture()
    const a = new MlsClient(connect(alice), alice)
    const b = new MlsClient(connect(bob), bob)
    await b.initialize(signal)
    const context = await a.create([bob.account], undefined, signal)
    const aRoom = roomKey(alice, room)
    await openRoom(aRoom, context)
    const replacement = { ...bob, device: uuid() }
    const nextClient = connect(replacement)
    const secondary = new MlsClient(nextClient, replacement)
    await expect(secondary.initialize(signal)).rejects.toMatchObject({ kind: 'identity_authorization_required' })

    const request = await secondary.enrollmentCode()
    await expect(a.authorizeDevice(request, signal)).rejects.toMatchObject({ kind: 'invalid_enrollment' })
    const bobClient = connect(bob)
    vi.spyOn(bobClient, 'listDevices').mockResolvedValue({ devices: [{
      device_id: replacement.device, name: 'Bob 2', created_at: 0, last_seen: 0, revoked: false,
    }] })
    const authorized = await new MlsClient(bobClient, bob).authorizeDevice(request, signal)
    await secondary.importAuthorization(authorized, signal)
    const primaryIdentity = await b.enrollmentStatus()
    expect(primaryIdentity.role).toBe('root')
    expect(await secondary.enrollmentStatus()).toEqual({ role: 'authorized', fingerprint: primaryIdentity.fingerprint })
    expect((await db.mlsIdentities.get(trustScope(replacement)))?.root).toBeUndefined()

    await enqueue(aRoom, '身份变化后禁止投递', 'text/plain', 'mls')
    const [first] = (await readTimeline(aRoom)).pending
    const stranger = { ...bob, device: uuid() }
    identities.delete(bob.account)
    await new MlsClient(connect(stranger), stranger).initialize(signal)
    await expect(a.prepare(context, first, signal)).rejects.toMatchObject({ kind: 'identity_changed' })
    const contact = (await db.trustedContacts.where('scope').equals(trustScope(alice)).toArray())[0]
    expect(contact.state).toBe('changed')
    await a.verify(bob.account, contact.fingerprint, signal)
    await expect(a.prepare(context, first, signal)).rejects.toMatchObject({ kind: 'mls_identity_rekey_required' })
    expect((await db.outbox.get(first.id))?.encrypted).toBeUndefined()
  })
})
