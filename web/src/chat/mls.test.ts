import { describe, expect, it } from 'vitest'
import { createCommit, createProposal, emptyPskIndex, encodeMlsMessage, processMessage } from 'ts-mls'
import { encode } from 'ts-mls/codec/tlsEncoder.js'
import { signWithLabel } from 'ts-mls/crypto/signature.js'
import { leafNodeTBSEncoder } from 'ts-mls/leafNode.js'
import {
  acceptWelcome, canonical, certificateBytes, cipherSuite, clientConfig, createMlsGroup, encryptMessage, generateIdentity, generatePackage,
  makeRotation, readCredential, readWelcome, receiveEvent, restoreState, serializeState,
} from './mls-crypto'
import type { MlsRoute } from './mls-crypto'
import { toBase64 } from './protocol'
import type { CommitIntent } from './protocol'

const id = () => crypto.randomUUID()
const commitAad = (route: MlsRoute, intent: CommitIntent) => canonical([
  1, 'event.mls_commit', route.generation, route.room, route.group, route.device, route.account,
  route.id, route.epoch, intent,
])

describe('RFC 9420 MLS', () => {
  it('joins from Welcome, restores state and exchanges messages across a rotation', async () => {
    const generation = id()
    const alice = { generation, account: id(), device: id() }
    const bob = { generation, account: id(), device: id() }
    const [aliceIdentity, bobIdentity] = await Promise.all([generateIdentity(alice), generateIdentity(bob)])
    const bobPackage = await generatePackage(bob, bobIdentity)
    const roots = new Map<string, string>([
      [alice.account, aliceIdentity.published.identity_pub_base64],
      [bob.account, bobIdentity.published.identity_pub_base64],
    ])
    const config = clientConfig((account, root) => roots.get(account) === root)
    const group = id()
    const room = id()
    const created = await createMlsGroup(alice, aliceIdentity, group, [bobPackage.publicPackage], config, '海风')
    expect(created.welcome).toBeDefined()
    const joined = await acceptWelcome(readWelcome(created.welcome!), bobPackage, config)
    expect(joined.title).toBe('海风')
    let a = restoreState(created.state, config)
    let b = restoreState(serializeState(joined.state), config)
    expect(b.groupContext.epoch).toBe(1n)
    const route = { generation, room, group, account: alice.account, device: alice.device, id: id(), epoch: '1' }
    const outbound = await encryptMessage(a, route, 'text/plain', 'Alice → Bob 🌊')
    a = restoreState(outbound.state, config)
    const forged = outbound.bytes.slice()
    forged[forged.length - 1] ^= 1
    await expect(receiveEvent(b, route, 'event.message', forged)).rejects.toThrow()
    await expect(receiveEvent(b, { ...route, account: bob.account }, 'event.message', outbound.bytes)).rejects.toThrow()
    await expect(receiveEvent(b, { ...route, room: id() }, 'event.message', outbound.bytes)).rejects.toThrow()
    const inbound = await receiveEvent(b, route, 'event.message', outbound.bytes)
    expect(inbound.text).toBe('Alice → Bob 🌊')
    b = restoreState(inbound.state, config)
    await expect(receiveEvent(b, route, 'event.message', outbound.bytes)).rejects.toThrow()

    const rotate = { ...route, id: id() }
    const commit = await makeRotation(a, rotate, [])
    const applied = await receiveEvent(b, rotate, 'event.mls_commit', commit.bytes)
    expect(applied.epoch).toBe('2')
    a = restoreState(commit.state, config)
    b = restoreState(applied.state, config)
    expect(a.groupContext.epoch).toBe(2n)

    const replyRoute = { ...route, account: bob.account, device: bob.device, id: id(), epoch: '2' }
    const reply = await encryptMessage(b, replyRoute, 'application/json', '{"message":"Bob → Alice"}')
    expect((await receiveEvent(a, replyRoute, 'event.message', reply.bytes)).text).toBe('{"message":"Bob → Alice"}')
  })
})

it('rejects a removal without an authorized revocation and excludes the removed device after Commit', async () => {
  const generation = id()
  const alice = { generation, account: id(), device: id() }
  const bob = { generation, account: id(), device: id() }
  const localAlice = await generateIdentity(alice)
  const localBob = await generateIdentity(bob)
  const kb = await generatePackage(bob, localBob)
  const config = clientConfig((account, root) => account === alice.account
    ? root === localAlice.published.identity_pub_base64 : account === bob.account && root === localBob.published.identity_pub_base64)
  const group = id()
  const created = await createMlsGroup(alice, localAlice, group, [kb.publicPackage], config)
  const b = (await acceptWelcome(readWelcome(created.welcome!), kb, config)).state
  const route = { generation, group, room: id(), device: alice.device, account: alice.account, id: id(), epoch: '1' }
  const rotation = await makeRotation(restoreState(created.state, config), route, [bob.device])
  await expect(receiveEvent(b, route, 'event.mls_commit', rotation.bytes)).rejects.toThrow()
  const removed = await receiveEvent(b, route, 'event.mls_commit', rotation.bytes, {
    authorizeRemoval: (account, device) => account === bob.account && device === bob.device,
  })
  expect(removed.removed).toBe(true)
  const next = { ...route, epoch: '2', id: id() }
  const msg = await encryptMessage(restoreState(rotation.state, config), next, 'text/plain', '换钥后')
  await expect(receiveEvent(restoreState(removed.state, config), next, 'event.message', msg.bytes)).rejects.toThrow()
})

it.each(['same account', 'another member', 'new member'] as const)(
  'applies an authorized Add for %s and carries the title to the new device', async (target) => {
    const generation = id()
    const alice = { generation, account: id(), device: id() }
    const bob = { generation, account: id(), device: id() }
    const next = { generation, account: target === 'same account' ? alice.account
      : target === 'another member' ? bob.account : id(), device: id() }
    const [localAlice, localBob] = await Promise.all([generateIdentity(alice), generateIdentity(bob)])
    const issuer = target === 'same account' ? localAlice : target === 'another member' ? localBob : undefined
    const localNext = await generateIdentity(next)
    if (issuer) {
      const { signing_pub_base64, version, expires_at } = localNext.published
      const signature = await crypto.subtle.sign('Ed25519', issuer.root!,
        certificateBytes(next.account, next.device, signing_pub_base64, version, expires_at))
      localNext.published.identity_pub_base64 = issuer.published.identity_pub_base64
      localNext.published.cert_base64 = toBase64(new Uint8Array(signature))
    }
    const kb = await generatePackage(bob, localBob)
    const kn = await generatePackage(next, localNext)
    const roots = new Map<string, string>([[alice.account, localAlice.published.identity_pub_base64],
      [bob.account, localBob.published.identity_pub_base64], [next.account, localNext.published.identity_pub_base64]])
    const config = clientConfig((account, root) => roots.get(account) === root)
    const route = { ...alice, group: id(), room: id(), id: id(), epoch: '1' }
    const title = '浮光海岸'
    const initial = await createMlsGroup(alice, localAlice, route.group, [kb.publicPackage], config, title)
    const receiver = (await acceptWelcome(readWelcome(initial.welcome!), kb, config)).state
    const intent: CommitIntent = [target === 'new member' ? [next.account] : [], [], [], [next.device]]
    const sender = restoreState(initial.state, config)
    const generated = await createCommit({ state: sender, cipherSuite: await cipherSuite() }, {
      extraProposals: [{ proposalType: 'add', add: { keyPackage: kn.publicPackage } }],
      ratchetTreeExtension: true,
      groupInfoExtensions: [{ extensionType: 0xff01, extensionData: new TextEncoder().encode(title) }],
      authenticatedData: commitAad(route, intent),
    })
    const bytes = encodeMlsMessage(generated.commit)
    const policy = { authorizeAddition: ([, account, device]: ReturnType<typeof readCredential>) =>
      account === next.account && device === next.device }
    await expect(receiveEvent(receiver, route, 'event.mls_commit', bytes, {
      ...policy, deliveryIntent: [[], [], [], []],
    })).rejects.toMatchObject({ kind: 'mls_invalid_event' })
    if (target !== 'same account') {
      await expect(receiveEvent(receiver, route, 'event.mls_commit', bytes, policy)).rejects.toMatchObject({ kind: 'mls_invalid_event' })
    }
    const applied = await receiveEvent(receiver, route, 'event.mls_commit', bytes,
      target === 'same account' ? policy : { ...policy, deliveryIntent: intent })
    expect(applied.epoch).toBe('2')
    const welcome = encodeMlsMessage({ version: 'mls10', wireformat: 'mls_welcome', welcome: generated.welcome! })
    const joined = await acceptWelcome(readWelcome(welcome), kn, config)
    expect(joined.title).toBe(title)
    expect(joined.state.groupContext.epoch).toBe(2n)
  },
)

it.each([false, true])('checks that a referenced Update preserves its proposer identity (replaced: %s)', async (replaced) => {
  const generation = id()
  const alice = { generation, account: id(), device: id() }
  const bob = { generation, account: id(), device: id() }
  const carol = { generation, account: id(), device: id() }
  const impostor = { generation, account: id(), device: id() }
  const actors = [alice, bob, carol, impostor]
  const [localAlice, localBob, localCarol, localImpostor] = await Promise.all(actors.map(generateIdentity))
  const roots = new Map<string, string>(actors.map(({ account }, index) => [account,
    [localAlice, localBob, localCarol, localImpostor][index].published.identity_pub_base64]))
  const config = clientConfig((account, root) => roots.get(account) === root)
  const [kb, kc] = await Promise.all([generatePackage(bob, localBob), generatePackage(carol, localCarol)])
  const packageForUpdate = replaced ? await generatePackage(impostor, localImpostor) : await generatePackage(bob, localBob)
  const route = { ...alice, group: id(), room: id(), id: id(), epoch: '1' }
  const initial = await createMlsGroup(alice, localAlice, route.group, [kb.publicPackage, kc.publicPackage], config)
  const welcome = readWelcome(initial.welcome!)
  const [b, c] = await Promise.all([acceptWelcome(welcome, kb, config), acceptWelcome(welcome, kc, config)])
  const cs = await cipherSuite()
  const tbs = { ...packageForUpdate.publicPackage.leafNode, leafNodeSource: 'update' as const,
    groupId: b.state.groupContext.groupId, leafIndex: b.state.privatePath.leafIndex }
  const update = { ...tbs, signature: await signWithLabel((replaced ? localImpostor : localBob).signing.signKey,
    'LeafNodeTBS', encode(leafNodeTBSEncoder)(tbs), cs.signature) }
  const { message } = await createProposal(b.state, true, { proposalType: 'update', update: { leafNode: update } }, cs)
  if (message.wireformat !== 'mls_public_message') throw new Error('Expected a public Update proposal')
  const a = await processMessage(message, restoreState(initial.state, config), emptyPskIndex, () => 'accept', cs)
  const receiver = await processMessage(message, c.state, emptyPskIndex, () => 'accept', cs)
  const result = await createCommit({ state: a.newState, cipherSuite: cs }, {
    wireAsPublicMessage: true, authenticatedData: commitAad(route, [[], [], [], []]),
  })
  const received = receiveEvent(receiver.newState, route, 'event.mls_commit', encodeMlsMessage(result.commit))
  if (replaced) await expect(received).rejects.toMatchObject({ kind: 'mls_invalid_event' })
  else await expect(received).resolves.toMatchObject({ epoch: '2', removed: false })
})
