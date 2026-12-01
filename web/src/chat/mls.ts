import type { ClientState, KeyPackage } from 'ts-mls'
import { verifyKeyPackage } from 'ts-mls/keyPackage.js'
import { verifyLeafNodeSignatureKeyPackage } from 'ts-mls/leafNode.js'
import { z } from 'zod'
import {
  acceptWelcome, canonical, certificateBytes, cipherSuite, clientConfig, createMlsGroup, day, decoder,
  encoder, encryptMessage, equal, fingerprint, generateIdentity, generatePackage, invalid, keyPackageReference, makeRotation,
  readCredential, readKeyPackage, readWelcome, receiveEvent, restoreState, seconds, serializeState,
  sorted, suiteId, validUuid, verifyCertificate,
} from './mls-crypto'
import type { MlsRoute } from './mls-crypto'
import { fromBase64, LimError, toBase64 } from './protocol'
import type { BinaryEvent, CommitRequest, Conversation, Identity, IdentityDirectory, LimClient, SendRecord } from './protocol'
import { db, directoryScope, position, recordMlsFailure, roomKey, trustScope } from './storage'
import type { LocalIdentity, MlsGroup, PendingMessage, SavedMessage, TrustedContact } from './storage'

const rotationInterval = day * 1000
const minimumPackages = 8
const freshRevision = () => crypto.randomUUID()
const renew = (error: unknown) => error instanceof LimError && error.kind === 'epoch_conflict'
const enrollmentRequest = z.tuple([z.literal('lim.enrollment.v1'), validUuid, validUuid, z.base64()])
const enrollmentReply = z.tuple([z.literal('lim.enrollment-certificate.v1'), validUuid, validUuid,
  z.base64(), z.base64(), z.number().int().positive(), z.number().int().positive(), z.base64()])
const absent = (error: unknown) => error instanceof LimError
  && ['not_found', 'not_found_or_forbidden', 'identity_not_found'].includes(error.kind)

type ObservedDirectory = IdentityDirectory & { contact?: TrustedContact }

async function saveKeyPackages(local: LocalIdentity, signal: AbortSignal) {
  signal.throwIfAborted()
  // Another tab can erase the identity while keys are being generated or uploaded.
  const updated = await db.mlsIdentities.update(local.key, { packages: local.packages })
  if (!updated) throw new LimError('mls_state_unavailable')
}

export class MlsClient {
  readonly #client: LimClient
  readonly #identity: Identity
  readonly #scope: string
  readonly #identityKey: string
  #registration?: Promise<LocalIdentity>
  #registeredAt = 0
  #checkedAt = 0

  constructor(client: LimClient, identity: Identity) {
    this.#client = client
    this.#identity = identity
    this.#scope = directoryScope(identity)
    this.#identityKey = trustScope(identity)
  }

  #lock<T>(key: string, operation: () => Promise<T>) {
    if (!navigator.locks) throw new LimError('mls_state_unavailable')
    return navigator.locks.request(`lim-mls/${key}`, operation)
  }

  initialize(signal: AbortSignal) {
    if (this.#registration) return this.#registration
    this.#registration = this.#lock(this.#identityKey, async () => {
      signal.throwIfAborted()
      const { generation, account } = this.#identity
      let local = await db.mlsIdentities.get(this.#identityKey)
      if (!local) {
        const existing = await this.#client.accountIdentity(generation, account, signal).catch((error: unknown) => {
          if (absent(error)) return null
          throw error
        })
        if (existing?.identity_pub_base64) throw new LimError('identity_authorization_required')
        local = await generateIdentity(this.#identity)
        await db.mlsIdentities.add(local)
      }
      if (Date.now() - this.#checkedAt < 60_000) return local
      await this.#client.registerIdentity(generation, local.published, signal)
      const expired = Object.entries(local.packages).filter(([, pkg]) => pkg.expiresAt + 30 * day < seconds())
      if (expired.length) {
        for (const [id] of expired) delete local.packages[id]
        await saveKeyPackages(local, signal)
      }
      let available = 0
      let probeSupported = true
      const retry = Object.entries(local.packages).filter(([, pkg]) => !pkg.uploaded && pkg.expiresAt > seconds())
      try {
        available = (await this.#client.uploadKeyPackages(generation, [], signal)).available
      } catch (error) {
        if (!(error instanceof LimError) || error.kind !== 'invalid_argument') throw error
        probeSupported = false
      }
      const current = local
      const localCount = Object.values(local.packages).filter((pkg) => pkg.uploaded && pkg.expiresAt > seconds()).length
      const target = probeSupported ? Math.max(0, minimumPackages - available)
        : localCount < minimumPackages ? minimumPackages - localCount
          : Date.now() - this.#registeredAt >= 60 * 60 * 1000 ? 1 : 0
      const additions = retry.length ? retry : await Promise.all(
        Array.from({ length: target }, async () => {
          const { publicPackage, ...pkg } = await generatePackage(this.#identity, current)
          return [crypto.randomUUID(), { ...pkg, keyPackageRef: await keyPackageReference(publicPackage) }] as const
        }),
      )
      if (additions.length) {
        local = { ...local, packages: { ...local.packages, ...Object.fromEntries(additions) } }
        await saveKeyPackages(local, signal)
        await this.#client.uploadKeyPackages(generation, additions.map(([id, pkg]) => ({
          id, cipher_suite: suiteId, package_base64: toBase64(pkg.publicBytes), expires_at: pkg.expiresAt,
        })), signal)
        for (const [id] of additions) local.packages[id] = { ...local.packages[id], uploaded: true }
        await saveKeyPackages(local, signal)
      }
      if (additions.length) this.#registeredAt = Date.now()
      this.#checkedAt = Date.now()
      return local
    }).finally(() => { this.#registration = undefined })
    return this.#registration
  }

  async enrollmentStatus() {
    const local = await db.mlsIdentities.get(this.#identityKey)
    return { role: !local ? 'new' : local.root ? 'root' : 'authorized',
      fingerprint: local ? await fingerprint(local.published.identity_pub_base64) : '' }
  }

  enrollmentDevice(code: string) {
    const result = enrollmentRequest.safeParse(this.#readCode(code))
    return result.success && result.data[1] === this.#identity.account ? result.data[2] : ''
  }

  async enrollmentCode() {
    return this.#lock(this.#identityKey, async () => {
      if (await db.mlsIdentities.get(this.#identityKey)) throw new LimError('invalid_enrollment')
      let request = await db.mlsEnrollment.get(this.#identityKey)
      if (!request) {
        request = { key: this.#identityKey, signing: await (await cipherSuite()).signature.keygen() }
        await db.mlsEnrollment.add(request)
      }
      return toBase64(canonical(['lim.enrollment.v1', this.#identity.account, this.#identity.device,
        toBase64(request.signing.publicKey)]))
    })
  }

  async authorizeDevice(code: string, signal: AbortSignal) {
    const parsed = enrollmentRequest.safeParse(this.#readCode(code))
    if (!parsed.success) throw new LimError('invalid_enrollment')
    const [, account, device, signing] = parsed.data
    const { generation } = this.#identity
    if (account !== this.#identity.account || device === this.#identity.device
      || fromBase64(signing).length !== 32) throw new LimError('invalid_enrollment')
    const local = await db.mlsIdentities.get(this.#identityKey)
    if (!local?.root) throw new LimError('identity_authorization_required')
    const directory = await this.#directory(account, signal)
    await this.#ownRoot(directory)
    const { devices } = await this.#client.listDevices(generation, signal)
    if (!devices.some((entry) => entry.device_id === device && !entry.revoked)) throw new LimError('invalid_enrollment')
    const previous = directory.devices.find((entry) => entry.device_id === device)
    if (previous?.revoked || (previous && previous.signing_pub_base64 !== signing)) throw new LimError('invalid_enrollment')
    const version = (previous?.version ?? 0) + 1
    const expiry = seconds() + 365 * day
    const cert = toBase64(new Uint8Array(await crypto.subtle.sign('Ed25519', local.root,
      certificateBytes(account, device, signing, version, expiry))))
    return toBase64(canonical(['lim.enrollment-certificate.v1', account, device,
      local.published.identity_pub_base64, signing, version, expiry, cert]))
  }

  async importAuthorization(code: string, signal: AbortSignal) {
    const parsed = enrollmentReply.safeParse(this.#readCode(code))
    if (!parsed.success) throw new LimError('invalid_enrollment')
    const [, account, device, root, signing, version, expiry, cert] = parsed.data
    if (account !== this.#identity.account || device !== this.#identity.device || expiry <= seconds()) {
      throw new LimError('invalid_enrollment')
    }
    await this.#lock(this.#identityKey, async () => {
      const request = await db.mlsEnrollment.get(this.#identityKey)
      const directory = await this.#directory(account, signal)
      if (!request || toBase64(request.signing.publicKey) !== signing || root !== directory.identity_pub_base64
        || !await verifyCertificate(root, account, device, signing, version, expiry, cert)) {
        throw new LimError('invalid_enrollment')
      }
      const published = { identity_pub_base64: root, signing_pub_base64: signing,
        version, expires_at: expiry, cert_base64: cert }
      await db.transaction('rw', db.mlsEnrollment, db.mlsIdentities, async () => {
        await db.mlsIdentities.add({ key: this.#identityKey, signing: request.signing, published, packages: {} })
        await db.mlsEnrollment.delete(this.#identityKey)
      })
    })
    this.#checkedAt = 0
    await this.initialize(signal)
  }

  #readCode(code: string): unknown {
    try {
      return code.length < 4096 ? JSON.parse(decoder.decode(fromBase64(code.trim()))) : null
    } catch {
      return null
    }
  }

  async #directory(account: string, signal: AbortSignal) {
    const directory = await this.#client.accountIdentity(this.#identity.generation, account, signal)
    if (directory.account_id !== account) throw new LimError('invalid_identity')
    return directory
  }

  async #trust(directory: IdentityDirectory) {
    const { account_id: account, identity_pub_base64: root } = directory
    const key = `${this.#identityKey}/${account}`
    const next = await fingerprint(root)
    return db.transaction('rw', db.trustedContacts, async () => {
      const current = await db.trustedContacts.get(key)
      if (current?.fingerprint === next) return current
      const value: TrustedContact = { key, scope: this.#identityKey, account, fingerprint: next,
        state: current ? 'changed' : 'tofu' }
      await db.trustedContacts.put(value)
      return value
    })
  }

  async observeContact(account: string, signal: AbortSignal) {
    const directory = await this.#directory(account, signal)
    signal.throwIfAborted()
    return this.#trust(directory)
  }

  async verify(account: string, expected: string, signal: AbortSignal) {
    const contact = await this.observeContact(account, signal)
    if (contact.fingerprint !== expected) throw new LimError('identity_changed')
    return db.transaction('rw', db.trustedContacts, async () => {
      const current = await db.trustedContacts.get(contact.key)
      if (current?.fingerprint !== expected) throw new LimError('identity_changed')
      await db.trustedContacts.put({ ...current, state: 'verified' })
      return current.state === 'changed'
    })
  }

  async #directories(accounts: string[], signal: AbortSignal) {
    const directories = new Map<string, ObservedDirectory>()
    for (const account of sorted(accounts)) {
      const directory = await this.#directory(account, signal)
      const contact = account === this.#identity.account ? undefined : await this.#trust(directory)
      directories.set(account, { ...directory, contact })
    }
    return directories
  }

  async #ownRoot(directory: IdentityDirectory | undefined) {
    const local = await db.mlsIdentities.get(this.#identityKey)
    if (!local || directory?.identity_pub_base64 !== local.published.identity_pub_base64) {
      throw new LimError('invalid_identity')
    }
    return local
  }

  async observe(conversation: Conversation, signal: AbortSignal) {
    const group = await db.mlsGroups.get(roomKey(this.#identity, conversation.conversation_id))
    const known = conversation.members?.map((member) => member.account) ?? []
    const roster = group ? restoreState(group.state, clientConfig(() => false)).ratchetTree.flatMap((node) =>
      node?.nodeType === 'leaf' ? [readCredential(node.leaf.credential)[1]] : []) : []
    const directories = await this.#directories([...known, ...roster], signal)
    if (roster.includes(this.#identity.account)) await this.#ownRoot(directories.get(this.#identity.account))
    return directories
  }

  #config(directories: Map<string, IdentityDirectory>) {
    return clientConfig((account, root) => directories.get(account)?.identity_pub_base64 === root)
  }

  async #assertTrusted(directories: Map<string, ObservedDirectory>) {
    const observed = [...directories.values()].flatMap(({ contact }) => contact ? [contact] : [])
    const current = await db.trustedContacts.bulkGet(observed.map((contact) => contact.key))
    if (current.some((contact, i) => !contact || contact.state === 'changed'
      || contact.fingerprint !== observed[i].fingerprint)) throw new LimError('identity_changed')
  }

  async #claim(expected: Map<string, string>, directories: Map<string, IdentityDirectory>,
    ignoreOwnDevices: Set<string>, signal: AbortSignal) {
    const claimed = expected.size
      ? (await this.#client.claimKeyPackages(this.#identity.generation, sorted(expected.values()), signal)).packages : []
    const packages = new Map<string, KeyPackage>()
    for (const pkg of claimed) {
      if (pkg.account_id === this.#identity.account && ignoreOwnDevices.has(pkg.device_id)) continue
      if (pkg.cipher_suite !== suiteId || expected.get(pkg.device_id) !== pkg.account_id
        || packages.has(pkg.device_id)) throw new LimError('invalid_identity')
      const kp = readKeyPackage(fromBase64(pkg.package_base64))
      const directory = directories.get(pkg.account_id)
      const registered = directory?.devices.find((entry) => entry.device_id === pkg.device_id)
      const [, leafAccount, leafDevice, root, signing, version, expiry, cert] = readCredential(kp.leafNode.credential)
      const cs = await cipherSuite()
      if (leafAccount !== pkg.account_id || leafDevice !== pkg.device_id || root !== directory?.identity_pub_base64
        || !registered || registered.revoked || signing !== registered.signing_pub_base64
        || cert !== registered.cert_base64 || expiry !== registered.expires_at || version !== registered.version
        || kp.leafNode.lifetime.notBefore > BigInt(seconds()) || kp.leafNode.lifetime.notAfter <= BigInt(seconds())
        || !await this.#config(directories).authService.validateCredential(kp.leafNode.credential, kp.leafNode.signaturePublicKey)
        || !await verifyKeyPackage(kp, cs.signature)
        || !await verifyLeafNodeSignatureKeyPackage(kp.leafNode, cs.signature)) throw new LimError('invalid_identity')
      packages.set(pkg.device_id, kp)
    }
    if (packages.size !== expected.size) throw new LimError('key_packages_unavailable')
    return packages
  }

  async create(accountIds: string[], title: string | undefined, signal: AbortSignal) {
    const { generation, account, device } = this.#identity
    const ids = sorted(accountIds)
    const key = `${this.#scope}/${JSON.stringify([ids, title ?? null])}`
    await this.initialize(signal)
    return this.#lock(key, async () => {
      let pending = await db.mlsCreations.get(key)
      const directories = await this.#directories([...ids, account], signal)
      const local = await this.#ownRoot(directories.get(account))
      await this.#assertTrusted(directories)
      if (!pending) {
        const expected = new Map<string, string>()
        for (const directory of directories.values()) {
          for (const entry of directory.devices) {
            if (!entry.revoked && entry.device_id !== device && entry.expires_at > seconds()) {
              expected.set(entry.device_id, directory.account_id)
            }
          }
        }
        if (ids.some((id) => id !== account && ![...expected.values()].includes(id))) {
          throw new LimError('key_packages_unavailable')
        }
        const packages = await this.#claim(expected, directories, new Set([device]), signal)
        const group = crypto.randomUUID()
        const created = await createMlsGroup(this.#identity, local, group, [...packages.values()], this.#config(directories), title)
        const welcome = created.welcome && toBase64(created.welcome)
        pending = {
          key, state: created.state, title,
          request: { profile: 'mls', client_create_key: crypto.randomUUID(), account_ids: ids,
            group_instance_id: group, welcomes: welcome
              ? [...packages.keys()].map((id) => ({ device_id: id, welcome_base64: welcome })) : [] },
        }
        await db.mlsCreations.put(pending)
      }
      const conversation = await this.#client.createConversation(generation, pending.request, signal)
      const state = restoreState(pending.state, this.#config(directories))
      const group = pending.request.group_instance_id!
      if (conversation.profile !== 'mls' || conversation.group_instance_id !== group) invalid()
      // The Delivery Service creates the room at business epoch 0. An initial
      // Add Commit has already advanced the RFC state to epoch 1 for its Welcomes.
      const initialEpoch = conversation.last_seq === '0' ? conversation.epoch! : '0'
      if (BigInt(initialEpoch) > state.groupContext.epoch) invalid()
      const row = this.#row(conversation, pending.state, initialEpoch, '0', pending.title)
      await db.transaction('rw', db.mlsGroups, db.mlsCreations, db.mlsTitles, async () => {
        if (!await db.mlsGroups.get(row.room)) {
          await this.#checkGroupBinding(row)
          await db.mlsGroups.add(row)
          if (pending.title) await db.mlsTitles.put({ room: row.room, title: pending.title })
        }
        await db.mlsCreations.delete(key)
      })
      return conversation
    })
  }

  #row(conversation: Conversation, state: Uint8Array<ArrayBuffer>, epoch: string, seq: string, title?: string): MlsGroup {
    return { room: roomKey(this.#identity, conversation.conversation_id), state, epoch, seq,
      groupInstanceId: conversation.group_instance_id!, revision: freshRevision(), updatedAt: Date.now(), title }
  }

  async #checkGroupBinding(row: MlsGroup) {
    const existing = await db.mlsGroups.where('groupInstanceId').equals(row.groupInstanceId)
      .and((entry) => entry.room.startsWith(`${this.#scope}/`) && entry.room !== row.room).first()
    if (existing) invalid()
  }

  async #welcomePackages(local: LocalIdentity, signal: AbortSignal) {
    const index = new Map<string, string>()
    const missingReferences = new Map<string, string>()
    for (const [id, pkg] of Object.entries(local.packages)) {
      let reference = pkg.keyPackageRef
      if (reference === undefined) {
        // Older LIM clients saved the public package and private keys without the RFC reference.
        signal.throwIfAborted()
        let published
        try {
          published = readKeyPackage(pkg.publicBytes)
        } catch {
          // An unreadable local package cannot receive an invitation. Keep the other keys usable.
          continue
        }
        reference = await keyPackageReference(published)
        missingReferences.set(id, reference)
      }
      index.set(reference, id)
    }
    return { index, missingReferences }
  }

  async ensureGroup(conversation: Conversation, signal: AbortSignal): Promise<MlsGroup> {
    const room = roomKey(this.#identity, conversation.conversation_id)
    const known = await db.mlsGroups.get(room)
    if (known) {
      if (known.groupInstanceId !== conversation.group_instance_id) throw new LimError('mls_state_unavailable')
      return known
    }
    await this.initialize(signal)
    return this.#lock(this.#identityKey, async () => {
      const latest = await db.mlsGroups.get(room)
      if (latest) {
        if (latest.groupInstanceId !== conversation.group_instance_id) throw new LimError('mls_state_unavailable')
        return latest
      }
      const { welcomes } = await this.#client.welcomes(this.#identity.generation, conversation.conversation_id, signal)
      const eligible = welcomes.filter((entry) => entry.group_instance_id === conversation.group_instance_id)
        .sort((a, b) => BigInt(a.join_seq) > BigInt(b.join_seq) ? -1 : 1)
      if (!eligible.length) throw new LimError('mls_state_unavailable')
      const directories = await this.#directories([this.#identity.account, ...(conversation.members?.map((member) => member.account) ?? [])], signal)
      const local = await this.#ownRoot(directories.get(this.#identity.account))
      if ([...directories.values()].some(({ contact }) => contact?.state === 'changed')) {
        throw new LimError('identity_changed')
      }
      const config = this.#config(directories)
      const { index, missingReferences } = await this.#welcomePackages(local, signal)
      for (const delivery of eligible) {
        signal.throwIfAborted()
        const welcome = readWelcome(fromBase64(delivery.welcome_base64))
        let packageId: string | undefined
        for (const { newMember } of welcome.secrets) {
          packageId = index.get(toBase64(newMember))
          if (packageId !== undefined) break
        }
        if (packageId === undefined) continue
        const pkg = local.packages[packageId]
        const { state, title } = await acceptWelcome(welcome, pkg, config).catch(invalid)
        const offset = state.groupContext.epoch - BigInt(delivery.epoch)
        if (!equal(state.groupContext.groupId, encoder.encode(delivery.group_instance_id))
          || offset < 0n || offset > 1n || BigInt(delivery.epoch) > BigInt(conversation.epoch!)
          || BigInt(delivery.join_seq) > BigInt(conversation.last_seq)) invalid()
        for (const node of state.ratchetTree) {
          if (node?.nodeType !== 'leaf') continue
          const [, account, device, , signing] = readCredential(node.leaf.credential)
          if (!directories.get(account)?.devices.some((entry) => entry.device_id === device
            && entry.signing_pub_base64 === signing && entry.expires_at > seconds())) invalid()
        }
        const row = this.#row(conversation, serializeState(state), delivery.epoch, delivery.join_seq, title)
        await db.transaction('rw', [db.mlsGroups, db.mlsIdentities, db.mlsTitles, db.trustedContacts], async () => {
          const current = await db.mlsIdentities.get(local.key)
          signal.throwIfAborted()
          if (!current) throw new LimError('mls_state_unavailable')
          const stored = current.packages[packageId]
          if (!stored || !equal(stored.publicBytes, pkg.publicBytes)) invalid()
          await this.#assertTrusted(directories)
          for (const [id, reference] of missingReferences) {
            if (current.packages[id]) current.packages[id].keyPackageRef = reference
          }
          delete current.packages[packageId]
          await db.mlsIdentities.put(current)
          await this.#checkGroupBinding(row)
          await db.mlsGroups.add(row)
          if (title) await db.mlsTitles.put({ room, title })
        })
        return row
      }
      throw new LimError('mls_state_unavailable')
    })
  }

  #route(conversation: Conversation, id: string, epoch: string): MlsRoute {
    return { generation: this.#identity.generation, room: conversation.conversation_id,
      group: conversation.group_instance_id!, device: this.#identity.device, account: this.#identity.account, id, epoch }
  }

  async apply(conversation: Conversation, before: MlsGroup, events: BinaryEvent[], signal: AbortSignal) {
    const directories = await this.observe(conversation, signal)
    const config = this.#config(directories)
    let after = { ...before }
    const decoded: SavedMessage[] = []
    for (const { header, payload } of events) {
      const sequence = header.conversation_seq
      try {
        signal.throwIfAborted()
        if (header.profile !== 'mls' || header.group_instance_id !== before.groupInstanceId
          || header.conversation_id !== conversation.conversation_id || header.recovery_generation !== this.#identity.generation
          || BigInt(sequence) !== BigInt(after.seq) + 1n) invalid()
        const intent = header.commit_intent
        for (const account of intent?.[0] ?? []) {
          if (directories.has(account)) continue
          const directory = await this.#directory(account, signal)
          await this.#trust(directory)
          directories.set(account, directory)
        }
        const route = { ...this.#route(conversation, header.client_message_id, after.epoch),
          account: header.account_id, device: header.device_id }
        let body: Pick<SavedMessage, 'text' | 'type'> | undefined
        if (header.account_id === this.#identity.account && header.device_id === this.#identity.device) {
          const pending = after.pendingCommit
          if (header.type === 'event.mls_commit' && pending && pending.body.client_message_id === route.id
            && equal(fromBase64(pending.body.commit_base64), payload)) {
            if (intent && !equal(canonical(intent.map(sorted)), canonical([
              sorted(pending.body.add_account_ids ?? []), sorted(pending.body.remove_account_ids ?? []),
              sorted(pending.body.remove_device_ids ?? []), sorted(pending.body.welcomes?.map((entry) => entry.device_id) ?? []),
            ]))) invalid()
            const state = restoreState(pending.state, config)
            const currentEpoch = restoreState(after.state, config).groupContext.epoch
            if (state.groupContext.epoch !== currentEpoch + 1n) invalid()
            after = { ...after, state: pending.state, epoch: (BigInt(route.epoch) + 1n).toString(),
              pendingCommit: undefined, updatedAt: Date.now() }
          } else if (header.type === 'event.message') {
            const sent = await db.outbox.get(route.id)
            if (sent?.room !== before.room || !sent.encrypted || sent.encrypted.epoch !== route.epoch
              || !equal(sent.encrypted.bytes, payload)) invalid()
            body = { text: sent.text, type: sent.contentType ?? 'text/plain' }
          } else {
            invalid()
          }
        } else {
          let result
          try {
            result = await receiveEvent(restoreState(after.state, config), route, header.type, payload, {
              deliveryIntent: intent,
              authorizeRemoval: (account, device) => directories.get(account)?.devices.some((entry) =>
                entry.device_id === device && entry.revoked) === true,
              authorizeAddition: ([, account, device, , key, version, expiry, cert]) =>
                directories.get(account)?.devices.some((entry) => entry.device_id === device
                  && entry.signing_pub_base64 === key && entry.version === version && entry.expires_at === expiry
                  && entry.cert_base64 === cert && (intent !== undefined || (!entry.revoked && expiry > seconds()))) === true,
            })
          } catch {
            invalid()
          }
          after = { ...after, state: result.state, epoch: result.epoch,
            ...(header.type === 'event.mls_commit' ? { pendingCommit: undefined, updatedAt: Date.now() } : {}) }
          if (result.removed) throw new LimError('not_found_or_forbidden')
          if (result.contentType !== undefined) body = { text: result.text, type: result.contentType }
        }
        if (header.type === 'event.message' && header.epoch !== route.epoch) invalid()
        if (header.type === 'event.mls_commit' && header.epoch !== route.epoch && header.epoch !== after.epoch) invalid()
        after.seq = sequence
        if (body) {
          const member = conversation.members?.find((entry) => entry.account === header.account_id)
          decoded.push({ ...body, room: before.room, id: route.id, seq: sequence, order: sequence.padStart(19, '0'),
            account: header.account_id, device: header.device_id,
            username: member?.username ?? header.username, display_name: member?.display_name ?? header.display_name,
            receivedAt: header.created_at === undefined ? Date.now() : header.created_at * 1000 })
        }
      } catch (error) {
        if (error instanceof LimError && error.kind === 'mls_invalid_event') await recordMlsFailure(before, sequence)
        throw error
      }
    }
    after.failure = undefined
    after.revision = freshRevision()
    return { before, after, decoded }
  }

  #checkRoster(state: ClientState, directories: Map<string, IdentityDirectory>) {
    for (const node of state.ratchetTree) {
      if (node?.nodeType !== 'leaf') continue
      const [, account, device, root, signing] = readCredential(node.leaf.credential)
      const directory = directories.get(account)
      const registered = directory?.devices.find((entry) => entry.device_id === device)
      if (directory?.identity_pub_base64 !== root || !registered
        || registered.signing_pub_base64 !== signing || registered.expires_at <= seconds()) {
        throw new LimError('mls_identity_rekey_required')
      }
      if (registered.revoked) throw new LimError('rekey_required')
    }
  }

  async prepare(conversation: Conversation, message: PendingMessage, signal: AbortSignal) {
    const directories = await this.observe(conversation, signal)
    await this.#assertTrusted(directories)
    return this.#lock(message.room, async () => {
      signal.throwIfAborted()
      const [group, pending] = await Promise.all([db.mlsGroups.get(message.room), db.outbox.get(message.id)])
      if (!pending || pending.status !== 'queued') return
      if (!group || group.groupInstanceId !== conversation.group_instance_id) throw new LimError('mls_state_unavailable')
      if (group.failure) invalid()
      const cursor = await position(message.room)
      if (!cursor || cursor.after !== group.seq || group.pendingCommit) throw new LimError('epoch_conflict', true)
      if (conversation.rekey_required && BigInt(conversation.epoch!) >= BigInt(group.epoch)) throw new LimError('rekey_required')
      if (BigInt(group.epoch) < BigInt(conversation.epoch!)) throw new LimError('epoch_conflict', true)
      const state = restoreState(group.state, this.#config(directories))
      this.#checkRoster(state, directories)
      if (pending.encrypted?.epoch === group.epoch) return pending.encrypted
      if (pending.encrypted) throw new LimError('epoch_conflict', true)
      const route = this.#route(conversation, pending.id, group.epoch)
      const encrypted = await encryptMessage(state,
        route, pending.contentType ?? 'text/plain', pending.text)
      const envelope = { groupInstanceId: group.groupInstanceId, epoch: group.epoch, bytes: encrypted.bytes }
      return db.transaction('rw', db.mlsGroups, db.outbox, async () => {
        const current = await db.mlsGroups.get(group.room)
        const item = await db.outbox.get(pending.id)
        if (!item || item.status !== 'queued') return
        if (current?.revision !== group.revision || item.encrypted) throw new LimError('epoch_conflict', true)
        if (current.failure) invalid()
        await db.mlsGroups.put({ ...group, state: encrypted.state, revision: freshRevision() })
        await db.outbox.update(item.id, { encrypted: envelope })
        return envelope
      })
    })
  }

  async send(conversation: Conversation, message: PendingMessage, signal: AbortSignal, reconcile: () => Promise<void>) {
    const encrypted = await this.prepare(conversation, message, signal).catch(async (error: unknown) => {
      if (!renew(error)) throw error
      const row = await db.outbox.get(message.id)
      // Resolve an uncertain prior delivery by replaying its exact ciphertext first.
      if (row?.status === 'queued' && row.encrypted) return row.encrypted
      throw error
    })
    if (!encrypted) return
    const header: SendRecord = {
      v: 1, type: 'message.send', request_id: message.id, recovery_generation: this.#identity.generation,
      conversation_id: conversation.conversation_id, client_message_id: message.id,
      profile: 'mls', content_type: 'mls', group_instance_id: encrypted.groupInstanceId, epoch: encrypted.epoch,
    }
    try {
      return await this.#client.sendBinary(header, encrypted.bytes, signal)
    } catch (error) {
      if (!renew(error)) throw error
      await reconcile()
      await db.transaction('rw', db.outbox, db.mlsGroups, async () => {
        const current = await db.outbox.get(message.id)
        const group = await db.mlsGroups.get(message.room)
        if (current?.status === 'queued' && current.encrypted?.epoch === encrypted.epoch && group
          && BigInt(group.epoch) > BigInt(encrypted.epoch)) {
          await db.outbox.update(message.id, { encrypted: undefined })
        }
      })
      throw new LimError('epoch_conflict', true)
    }
  }

  async rotate(conversation: Conversation, signal: AbortSignal, manual = false, addOwnDevices: boolean | string = false) {
    const room = roomKey(this.#identity, conversation.conversation_id)
    const group = await db.mlsGroups.get(room)
    if (!group && typeof addOwnDevices === 'string') throw new LimError('mls_state_unavailable')
    if (!group || (!manual && !group.pendingCommit && !conversation.rekey_required
      && Date.now() - group.updatedAt < rotationInterval)) return false
    const cursor = await position(room)
    if (!cursor || cursor.after !== group.seq || BigInt(group.epoch) < BigInt(conversation.epoch!)) {
      throw new LimError('epoch_conflict', true)
    }
    const directories = await this.observe(conversation, signal)
    await this.#assertTrusted(directories)
    const pending = await this.#lock(room, async () => {
      const current = await db.mlsGroups.get(room)
      if (current?.revision !== group.revision) throw new LimError('epoch_conflict', true)
      if (current.failure) invalid()
      if (current.pendingCommit) return current.pendingCommit
      const localOutbox = await db.outbox.where('room').equals(room).toArray()
      if (localOutbox.some((message) => message.status === 'queued' && message.encrypted)) {
        throw new LimError('epoch_conflict', true)
      }
      const state = restoreState(current.state, this.#config(directories))
      const remove: string[] = []
      const ownDevices = new Set<string>()
      for (const node of state.ratchetTree) {
        if (node?.nodeType !== 'leaf') continue
        const [, account, device] = readCredential(node.leaf.credential)
        if (account === this.#identity.account) ownDevices.add(device)
        if (directories.get(account)?.devices.some((entry) => entry.device_id === device && entry.revoked)) remove.push(device)
      }
      let add = new Map<string, KeyPackage>()
      if (addOwnDevices) {
        const local = directories.get(this.#identity.account)
        if (typeof addOwnDevices === 'string') {
          if (!local?.devices.some((entry) => entry.device_id === addOwnDevices && !entry.revoked && entry.expires_at > seconds())) {
            throw new LimError('mls_target_pending')
          }
          if (ownDevices.has(addOwnDevices)) return undefined
        }
        const expected = new Map(local?.devices.filter((entry) =>
          (typeof addOwnDevices !== 'string' || entry.device_id === addOwnDevices) && !entry.revoked && entry.expires_at > seconds() && !ownDevices.has(entry.device_id))
          .map((entry) => [entry.device_id, this.#identity.account]))
        if (!expected.size) throw new LimError('mls_no_devices_to_add')
        add = await this.#claim(expected, directories, ownDevices, signal)
      }
      if (conversation.rekey_required && !remove.length) {
        if (BigInt(group.epoch) > BigInt(conversation.epoch!)) return undefined
        throw new LimError('rekey_required')
      }
      const route = this.#route(conversation, crypto.randomUUID(), current.epoch)
      const rotated = await makeRotation(state, route, remove, add, current.title)
      const body: CommitRequest = { client_message_id: route.id, group_instance_id: route.group,
        expected_epoch: route.epoch, commit_base64: toBase64(rotated.bytes), remove_device_ids: sorted(remove), welcomes: rotated.welcomes }
      const next = { body, state: rotated.state }
      await db.transaction('rw', db.mlsGroups, db.outbox, async () => {
        if ((await db.mlsGroups.get(room))?.revision !== current.revision) throw new LimError('epoch_conflict', true)
        await db.mlsGroups.put({ ...current, pendingCommit: next, revision: freshRevision() })
      })
      return next
    })
    if (!pending) return false
    try {
      const receipt = await this.#client.commit(this.#identity.generation, conversation.conversation_id, pending.body, signal)
      if (BigInt(receipt.epoch) !== BigInt(pending.body.expected_epoch) + 1n) invalid()
      return true
    } catch (error) {
      if (renew(error) || (error instanceof LimError && !error.retryable && !['network', 'invalid_response'].includes(error.kind))) {
        await db.transaction('rw', db.mlsGroups, async () => {
          const current = await db.mlsGroups.get(room)
          if (current?.pendingCommit?.body.client_message_id === pending.body.client_message_id) {
            await db.mlsGroups.put({ ...current, pendingCommit: undefined, revision: freshRevision() })
          }
        })
      }
      throw error
    }
  }
}
