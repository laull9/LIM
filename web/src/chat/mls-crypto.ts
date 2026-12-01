import {
  createApplicationMessage, createCommit, createGroup, decodeGroupState, decodeMlsMessage,
  defaultCapabilities, emptyPskIndex, encodeGroupState, encodeMlsMessage, generateKeyPackageWithKey, getCiphersuiteFromName,
  getCiphersuiteImpl, joinGroupWithExtensions, processMessage, zeroOutUint8Array,
} from 'ts-mls'
import type { ClientConfig, ClientState, Credential, Decoder, IncomingMessageCallback, KeyPackage, Proposal, Welcome } from 'ts-mls'
import { defaultClientConfig } from 'ts-mls/clientConfig.js'
import { makeKeyPackageRef } from 'ts-mls/keyPackage.js'
import { decryptSenderData } from 'ts-mls/privateMessage.js'
import { z } from 'zod'
import { commitIntent, fromBase64, LimError, toBase64 } from './protocol'
import type { CommitIntent, EventHeader, Identity } from './protocol'
import type { LocalIdentity } from './storage'

export const suiteName = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519'
export const suiteId = 1
export const encoder = new TextEncoder()
export const decoder = new TextDecoder('utf-8', { fatal: true })
export const day = 24 * 60 * 60
const titleExtension = 0xff01
export const validUuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
const credentialSchema = z.tuple([
  z.literal('lim.device.v1'), validUuid, validUuid, z.base64(), z.base64(),
  z.number().int().positive(), z.number().int().positive(), z.base64(),
])
type DeviceCredential = z.infer<typeof credentialSchema>
export type MlsRoute = { generation: string; room: string; group: string; device: string; account: string; id: string; epoch: string }
interface CommitPolicy {
  authorizeRemoval?: (account: string, device: string) => boolean
  authorizeAddition?: (credential: DeviceCredential) => boolean
  deliveryIntent?: CommitIntent
}
let suite: ReturnType<typeof getCiphersuiteImpl> | undefined
export const cipherSuite = () => (suite ??= getCiphersuiteImpl(getCiphersuiteFromName(suiteName)))
export const seconds = () => Math.floor(Date.now() / 1000)
export const canonical = (value: unknown) => encoder.encode(JSON.stringify(value))
export const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i])
export const sorted = (values: Iterable<string>) => [...new Set(values)].sort()

export function invalid(): never { throw new LimError('mls_invalid_event') }
export function decodeExact<T>(decode: Decoder<T>, bytes: Uint8Array) {
  const result = decode(bytes, 0)
  if (!result || result[1] !== bytes.length) invalid()
  return result[0]
}

export function certificateBytes(account: string, device: string, publicKey: string, version: number, expiry: number) {
  return canonical(['lim.device-certificate.v1', account, device, publicKey, version, expiry])
}

export async function verifyCertificate(root: string, account: string, device: string, signing: string,
  version: number, expiry: number, signature: string) {
  const key = await crypto.subtle.importKey('raw', fromBase64(root), 'Ed25519', false, ['verify'])
  return crypto.subtle.verify('Ed25519', key, fromBase64(signature),
    certificateBytes(account, device, signing, version, expiry))
}

export async function generateIdentity(identity: Identity): Promise<LocalIdentity> {
  const root = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  const signing = await (await cipherSuite()).signature.keygen()
  const identity_pub_base64 = toBase64(new Uint8Array(await crypto.subtle.exportKey('raw', root.publicKey)))
  const signing_pub_base64 = toBase64(signing.publicKey)
  const version = 1
  const expires_at = seconds() + 365 * day
  const cert_base64 = toBase64(new Uint8Array(await crypto.subtle.sign('Ed25519', root.privateKey,
    certificateBytes(identity.account, identity.device, signing_pub_base64, version, expires_at))))
  return {
    key: `${identity.account}/${identity.device}`, root: root.privateKey, signing, packages: {},
    published: { identity_pub_base64, signing_pub_base64, version, expires_at, cert_base64 },
  }
}

function credentialFor(identity: Identity, local: LocalIdentity): Credential {
  const { identity_pub_base64, signing_pub_base64, version, expires_at, cert_base64 } = local.published
  return { credentialType: 'basic', identity: canonical([
    'lim.device.v1', identity.account, identity.device, identity_pub_base64, signing_pub_base64,
    version, expires_at, cert_base64,
  ]) }
}

export function readCredential(credential: Credential): DeviceCredential {
  if (credential.credentialType !== 'basic') invalid()
  const value = credentialSchema.safeParse(JSON.parse(decoder.decode(credential.identity)))
  if (!value.success) invalid()
  return value.data
}

export function readKeyPackage(bytes: Uint8Array) {
  const message = decodeExact(decodeMlsMessage, bytes)
  if (message.version !== 'mls10' || message.wireformat !== 'mls_key_package'
    || message.keyPackage.version !== 'mls10' || message.keyPackage.cipherSuite !== suiteName) invalid()
  return message.keyPackage
}

export async function keyPackageReference(pkg: KeyPackage) {
  return toBase64(await makeKeyPackageRef(pkg, (await cipherSuite()).hash))
}

export async function generatePackage(identity: Identity, local: LocalIdentity) {
  const expiresAt = seconds() + 7 * day
  const capabilities = { ...defaultCapabilities(), extensions: [titleExtension] }
  const { publicPackage, privatePackage } = await generateKeyPackageWithKey(
    credentialFor(identity, local), capabilities,
    { notBefore: BigInt(seconds() - 60), notAfter: BigInt(expiresAt) }, [], local.signing, await cipherSuite(),
  )
  return {
    publicPackage, privateKeys: privatePackage, expiresAt, uploaded: false,
    publicBytes: new Uint8Array(encodeMlsMessage({ version: 'mls10', wireformat: 'mls_key_package', keyPackage: publicPackage })),
  }
}

export function clientConfig(validateRoot: (account: string, root: string) => boolean): ClientConfig {
  return {
    ...defaultClientConfig,
    keyRetentionConfig: { ...defaultClientConfig.keyRetentionConfig, retainKeysForEpochs: 0, retainKeysForGenerations: 0 },
    authService: {
      async validateCredential(credential, key) {
        try {
          const [, account, device, root, signing, version, expiry, cert] = readCredential(credential)
          return validateRoot(account, root) && toBase64(key) === signing
            && await verifyCertificate(root, account, device, signing, version, expiry, cert)
        } catch {
          return false
        }
      },
    },
  }
}

export const serializeState = (state: ClientState) => new Uint8Array(encodeGroupState(state))
export const restoreState = (bytes: Uint8Array, config: ClientConfig): ClientState =>
  ({ ...decodeExact(decodeGroupState, bytes), clientConfig: config })

function associatedData(route: MlsRoute, type: 'event.message' | 'event.mls_commit', intent?: CommitIntent) {
  return canonical([1, type, route.generation, route.room, route.group, route.device, route.account,
    route.id, route.epoch, ...(intent ? [intent] : [])])
}

function leaf(state: ClientState, index: number) {
  const node = state.ratchetTree[index * 2]
  if (node?.nodeType !== 'leaf') invalid()
  return readCredential(node.leaf.credential)
}

function sameSigningIdentity(before: DeviceCredential, after: DeviceCredential) {
  return before[1] === after[1] && before[2] === after[2] && before[3] === after[3] && before[4] === after[4]
}

function validateCommit(state: ClientState, route: MlsRoute, senderIndex: number, intent: CommitIntent,
  policy: CommitPolicy): IncomingMessageCallback {
  const [addAccounts, removeAccounts, removeDevices, welcomeDevices] = intent
  const delivery = policy.deliveryIntent?.map(sorted)
  if (!equal(canonical(intent), canonical(intent.map(sorted)))
    || (delivery ? !equal(canonical(intent), canonical(delivery)) : (addAccounts.length || removeAccounts.length))) invalid()

  const roster = new Map<string, string>()
  for (const node of state.ratchetTree) {
    if (node?.nodeType !== 'leaf') continue
    const [, account, device] = readCredential(node.leaf.credential)
    roster.set(device, account)
  }
  const expectedRemovals = new Set(removeDevices)
  for (const [device, account] of roster) {
    if (removeAccounts.includes(account)) expectedRemovals.add(device)
  }

  return (incoming) => {
    if (incoming.kind !== 'commit' || incoming.senderLeafIndex !== senderIndex) return 'reject'
    const removed: string[] = []
    const added: string[] = []
    const addedAccounts = new Set<string>()
    for (const { proposal, senderLeafIndex } of incoming.proposals) {
      if (proposal.proposalType === 'update') {
        // Referenced Updates belong to the authenticated proposer. A committer's own rotation is in UpdatePath.
        if (senderLeafIndex === undefined || !sameSigningIdentity(leaf(state, senderLeafIndex),
          readCredential(proposal.update.leafNode.credential))) return 'reject'
      } else if (proposal.proposalType === 'remove') {
        const [, account, device] = leaf(state, proposal.remove.removed)
        if (!delivery && !policy.authorizeRemoval?.(account, device)) return 'reject'
        removed.push(device)
      } else if (proposal.proposalType === 'add') {
        const credential = readCredential(proposal.add.keyPackage.leafNode.credential)
        const [, account, device] = credential
        if ((!delivery && account !== route.account) || roster.has(device) || added.includes(device)
          || removeAccounts.includes(account) || !policy.authorizeAddition?.(credential)) return 'reject'
        if (addAccounts.includes(account)) addedAccounts.add(account)
        added.push(device)
      } else {
        return 'reject'
      }
    }
    return equal(canonical([sorted(removed), sorted(added), sorted(addedAccounts)]),
      canonical([sorted(expectedRemovals), welcomeDevices, addAccounts])) ? 'accept' : 'reject'
  }
}

export async function encryptMessage(state: ClientState, route: MlsRoute, type: string, text: string) {
  const result = await createApplicationMessage(state, canonical([type, text]), await cipherSuite(),
    associatedData(route, 'event.message'))
  return {
    state: serializeThenForget(result.newState, result.consumed),
    bytes: new Uint8Array(encodeMlsMessage({
      version: 'mls10', wireformat: 'mls_private_message', privateMessage: result.privateMessage,
    })),
  }
}

function serializeThenForget(state: ClientState, consumed: Uint8Array[]) {
  const bytes = serializeState(state)
  consumed.forEach(zeroOutUint8Array)
  return bytes
}

export async function receiveEvent(
  state: ClientState,
  route: MlsRoute,
  type: EventHeader['type'],
  bytes: Uint8Array,
  policy: CommitPolicy = {},
) {
  const message = decodeExact(decodeMlsMessage, bytes)
  const cs = await cipherSuite()
  let frame
  let senderIndex
  if (message.wireformat === 'mls_private_message') {
    frame = message.privateMessage
    senderIndex = (await decryptSenderData(frame, state.keySchedule.senderDataSecret, cs))?.leafIndex
  } else if (message.wireformat === 'mls_public_message' && type === 'event.mls_commit') {
    frame = message.publicMessage.content
    senderIndex = frame.sender.senderType === 'member' ? frame.sender.leafIndex : undefined
  } else {
    invalid()
  }
  if (senderIndex === undefined || !equal(frame.groupId, encoder.encode(route.group)) || frame.epoch !== state.groupContext.epoch
    || frame.contentType !== (type === 'event.message' ? 'application' : 'commit')) invalid()
  const sender = leaf(state, senderIndex)
  const [, account, device] = sender
  if (device !== route.device || account !== route.account) invalid()

  let intent: CommitIntent | undefined
  if (type === 'event.mls_commit') {
    const metadata = z.array(z.unknown()).parse(JSON.parse(decoder.decode(frame.authenticatedData)))
    intent = commitIntent.parse(metadata[9])
  }
  if (!equal(frame.authenticatedData, associatedData(route, type, intent))) invalid()
  const validate = intent ? validateCommit(state, route, senderIndex, intent, policy) : () => 'reject' as const
  const result = await processMessage(message, state, emptyPskIndex, validate, cs)
  if (type === 'event.mls_commit' && result.kind === 'newState' && result.actionTaken === 'accept') {
    if (!sameSigningIdentity(sender, leaf(result.newState, senderIndex))) invalid()
    const removed = result.newState.groupActiveState.kind === 'removedFromGroup'
    if (!removed && result.newState.groupContext.epoch !== state.groupContext.epoch + 1n) invalid()
    return { state: serializeThenForget(result.newState, result.consumed),
      epoch: (BigInt(route.epoch) + 1n).toString(), removed }
  }
  if (type === 'event.message' && result.kind === 'applicationMessage') {
    const [contentType, text] = z.tuple([z.enum(['text/plain', 'application/json']), z.string()])
      .parse(JSON.parse(decoder.decode(result.message)))
    return { state: serializeThenForget(result.newState, result.consumed),
      epoch: route.epoch, contentType, text }
  }
  invalid()
}

export async function createMlsGroup(identity: Identity, local: LocalIdentity, group: string,
  packages: KeyPackage[], config: ClientConfig, title?: string) {
  const cs = await cipherSuite()
  const own = await generatePackage(identity, local)
  const initial = await createGroup(encoder.encode(group), own.publicPackage, own.privateKeys,
    [], cs, config)
  if (!packages.length) return { state: serializeState(initial), welcome: undefined }
  const extraProposals: Proposal[] = packages.map((keyPackage) => ({ proposalType: 'add', add: { keyPackage } }))
  const result = await createCommit({ state: initial, cipherSuite: cs }, {
    extraProposals, ratchetTreeExtension: true,
    groupInfoExtensions: title ? [{ extensionType: titleExtension, extensionData: encoder.encode(title) }] : [],
    authenticatedData: canonical(['lim.create.v1', identity.generation, group, identity.account, identity.device]),
  })
  if (!result.welcome) invalid()
  return {
    state: serializeThenForget(result.newState, result.consumed),
    welcome: new Uint8Array(encodeMlsMessage({ version: 'mls10', wireformat: 'mls_welcome', welcome: result.welcome })),
  }
}

export function readWelcome(bytes: Uint8Array): Welcome {
  const message = decodeExact(decodeMlsMessage, bytes)
  if (message.version !== 'mls10' || message.wireformat !== 'mls_welcome'
    || message.welcome.cipherSuite !== suiteName) invalid()
  return message.welcome
}

export async function acceptWelcome(welcome: Welcome, pkg: LocalIdentity['packages'][string], config: ClientConfig) {
  const [state, extensions] = await joinGroupWithExtensions(welcome, readKeyPackage(pkg.publicBytes), pkg.privateKeys,
    emptyPskIndex, await cipherSuite(), undefined, undefined, config)
  const extension = extensions.find((entry) => entry.extensionType === titleExtension)
  return { state, title: extension ? decoder.decode(extension.extensionData) : undefined }
}

export async function makeRotation(
  state: ClientState, route: MlsRoute, remove: string[], add = new Map<string, KeyPackage>(), title?: string,
) {
  const extraProposals: Proposal[] = []
  for (const [index, node] of state.ratchetTree.entries()) {
    if (node?.nodeType === 'leaf' && remove.includes(readCredential(node.leaf.credential)[2])) {
      extraProposals.push({ proposalType: 'remove', remove: { removed: index / 2 } })
    }
  }
  for (const keyPackage of add.values()) extraProposals.push({ proposalType: 'add', add: { keyPackage } })
  const result = await createCommit({ state, cipherSuite: await cipherSuite() }, {
    extraProposals, ratchetTreeExtension: add.size > 0,
    groupInfoExtensions: title ? [{ extensionType: titleExtension, extensionData: encoder.encode(title) }] : [],
    authenticatedData: associatedData(route, 'event.mls_commit', [[], [], sorted(remove), sorted(add.keys())]),
  })
  const welcome = result.welcome && toBase64(encodeMlsMessage({
    version: 'mls10', wireformat: 'mls_welcome', welcome: result.welcome,
  }))
  if (add.size && !welcome) invalid()
  return { state: serializeThenForget(result.newState, result.consumed),
    bytes: new Uint8Array(encodeMlsMessage(result.commit)),
    welcomes: welcome ? [...add.keys()].map((device_id) => ({ device_id, welcome_base64: welcome })) : undefined }
}

export async function fingerprint(root: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', fromBase64(root)))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase()
}
