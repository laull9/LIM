import { z } from 'zod'
import type { DescMessage, MessageInitShape } from '@bufbuild/protobuf'
import { decodeGrpcReply, decodeRpcId, encodeGrpcMessage, encodeRpcId, GRPC_WEB } from './grpc-wire'

export const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
export const sequence = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || value <= '9223372036854775807')
const token = z.string().regex(/^[0-9a-f]{64}$/)
const account = z.object({ account: uuid, username: z.string(), display_name: z.string() })
const contactEntry = account.extend({
  remark: z.string().optional(),
  group_tag: z.string().optional(),
  starred: z.boolean().optional(),
  updated_at: z.number().int().nonnegative().optional(),
})
const contactRequest = z.object({
  request_id: uuid,
  from_account: uuid, from_username: z.string(), from_display_name: z.string(),
  to_account: uuid, to_username: z.string(), to_display_name: z.string(),
  note: z.string(),
  status: z.enum(['pending', 'accepted', 'rejected', 'canceled']),
  created_at: z.number().int().nonnegative(),
  updated_at: z.number().int().nonnegative(),
})
const requestReply = z.object({ request: contactRequest, contact: contactEntry.optional() })
const accountPrefs = z.object({
  direct_policy: z.enum(['everyone', 'contacts_only']),
  call_policy: z.enum(['everyone', 'contacts_only', 'nobody']),
})
const iceConfig = z.object({
  ice_servers: z.array(z.object({
    urls: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    username: z.string().optional(),
    credential: z.string().optional(),
  })),
  ttl_seconds: z.number().int().nonnegative(),
})
const ok = z.object({ ok: z.literal(true) })
export const CONTACT_TEXT_LIMITS = { remark: 48, group_tag: 32, note: 160 } as const
export const utf8Length = (value: string) => new TextEncoder().encode(value).length
const contactText = (limit: number) => z.string().refine((value) =>
  utf8Length(value) <= limit && !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value))
const contactPatch = contactEntry.pick({ starred: true }).extend({
  remark: contactText(CONTACT_TEXT_LIMITS.remark).optional(),
  group_tag: contactText(CONTACT_TEXT_LIMITS.group_tag).optional(),
})
export type ContactEntry = z.infer<typeof contactEntry>
export type ContactRequest = z.infer<typeof contactRequest>
export type ContactPatch = z.infer<typeof contactPatch>
export type AccountPrefs = z.infer<typeof accountPrefs>

const sessionInfo = z.object({
  generation: uuid,
  account: uuid,
  device: uuid,
  username: z.string().optional(),
  display_name: z.string().optional(),
})
const conversation = z.object({
  conversation_id: uuid,
  after: sequence,
  last_seq: sequence,
  read_seq: sequence.optional(),
  profile: z.enum(['host', 'mls']),
  group_instance_id: uuid.optional(),
  epoch: sequence.optional(),
  rekey_required: z.boolean().optional(),
  kind: z.enum(['direct', 'group', 'self', 'system']).optional(),
  title: z.string().optional(),
  members: z.array(account).optional(),
}).refine(({ after, last_seq, profile, group_instance_id, epoch }) =>
  BigInt(after) <= BigInt(last_seq) && (profile === 'host' || (group_instance_id !== undefined && epoch !== undefined)))
const contentType = z.enum(['text/plain', 'application/json', 'application/octet-stream'])
// Account adds, account removals, explicit device removals, and Welcome recipients.
export const commitIntent = z.tuple([z.array(uuid), z.array(uuid), z.array(uuid), z.array(uuid)])
export type CommitIntent = z.infer<typeof commitIntent>
const event = z.object({
  seq: sequence,
  device_id: uuid,
  client_message_id: uuid,
  content_type: contentType,
  payload_base64: z.base64().min(1),
  created_at: z.number().int().nonnegative().optional(),
  account_id: uuid.optional(),
  username: z.string().optional(),
  display_name: z.string().optional(),
})
const eventHeader = z.object({
  v: z.literal(1),
  type: z.enum(['event.message', 'event.mls_commit']),
  recovery_generation: uuid,
  conversation_id: uuid,
  conversation_seq: sequence,
  device_id: uuid,
  account_id: uuid,
  username: z.string().optional(),
  display_name: z.string().optional(),
  client_message_id: uuid,
  profile: z.enum(['host', 'mls']),
  content_type: z.union([contentType, z.literal('mls')]),
  group_instance_id: uuid.optional(),
  epoch: sequence.optional(),
  commit_intent: commitIntent.optional(),
  created_at: z.number().int().nonnegative().optional(),
}).refine((header) => header.conversation_seq !== '0'
  && (header.commit_intent === undefined || header.type === 'event.mls_commit') && (header.profile === 'mls'
  ? header.content_type === 'mls' && header.group_instance_id !== undefined && header.epoch !== undefined
  : header.type === 'event.message' && header.content_type !== 'mls'
    && header.group_instance_id === undefined && header.epoch === undefined))

const identityDevice = z.object({
  device_id: uuid, signing_pub_base64: z.base64(), cert_base64: z.base64(),
  version: z.number().int().positive(), expires_at: z.number().int(), revoked: z.boolean(),
})
const identityDirectory = z.object({
  account_id: uuid, identity_pub_base64: z.base64(), devices: z.array(identityDevice),
})
const claimedPackages = z.object({
  packages: z.array(z.object({
    id: uuid, account_id: uuid, device_id: uuid, cipher_suite: z.number().int(),
    package_base64: z.base64(),
  })),
})
const welcome = z.object({
  epoch: sequence, join_seq: sequence, group_instance_id: uuid, welcome_base64: z.base64(),
})
const binaryReceipt = z.object({
  v: z.literal(1), type: z.literal('message.accepted'), request_id: uuid,
  recovery_generation: uuid, conversation_id: uuid, conversation_seq: sequence,
  replayed: z.boolean(),
})

export type EventHeader = z.infer<typeof eventHeader>
export type BinaryEvent = { header: EventHeader; payload: Uint8Array<ArrayBuffer> }
export type IdentityDirectory = z.infer<typeof identityDirectory>
export type PublishedIdentity = Omit<z.infer<typeof identityDevice>, 'device_id' | 'revoked'> & {
  identity_pub_base64: string
}
export interface WelcomeDelivery { device_id: string; welcome_base64: string }
export interface ConversationRequest {
  client_create_key: string
  profile: Conversation['profile']
  account_ids: string[]
  title?: string
  group_instance_id?: string
  welcomes?: WelcomeDelivery[]
}
export interface CommitRequest {
  client_message_id: string
  group_instance_id: string
  expected_epoch: string
  commit_base64: string
  add_account_ids?: string[]
  remove_account_ids?: string[]
  remove_device_ids?: string[]
  welcomes?: WelcomeDelivery[]
}
export type SendRecord = {
  v: 1
  type: 'message.send'
  request_id: string
  recovery_generation: string
  conversation_id: string
  client_message_id: string
} & ({ profile: 'host'; content_type: SendContentType }
  | { profile: 'mls'; content_type: 'mls'; group_instance_id: string; epoch: string })

const eventPage = z.object({ events: z.array(event), up_to: sequence, next_after: sequence })
const receipt = z.object({ seq: sequence, replayed: z.boolean() })
const directoryPage = z.object({ conversations: z.array(conversation), next_after: uuid.nullable() })
export const authResult = z.object({
  generation: uuid,
  account: uuid,
  device: uuid,
  username: z.string(),
  display_name: z.string(),
  access_token: token,
  refresh_token: token,
  access_expires_at: z.number().int().nonnegative(),
  refresh_expires_at: z.number().int().nonnegative(),
})
const device = z.object({
  device_id: uuid,
  name: z.string(),
  created_at: z.number().int().nonnegative(),
  last_seen: z.number().int().nonnegative(),
  revoked: z.boolean(),
})
const mediaMeta = z.object({
  media_id: uuid,
  conversation_id: uuid,
  mime_type: z.string(),
  filename: z.string(),
  size: z.number().int().nonnegative(),
})
const mediaInit = z.object({
  media_id: uuid,
  chunk_size: z.number().int().positive(),
  max_bytes: z.number().int().positive(),
  resume: z.boolean().optional(),
})
const mediaUploadProgress = z.object({ complete: z.boolean(), received: z.array(z.number().int().nonnegative()).max(64) })
type MediaUpload = { key: string; session: z.infer<typeof mediaInit>; received: Set<number> }
const errorDetail = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.object({ name: z.string().optional(), retryable: z.boolean().optional(), sequence: sequence.optional() }).optional(),
})
const httpError = z.object({ code: z.string().min(1), sequence: sequence.optional(), retryable: z.boolean().optional() })
const rpcResponse = z.union([
  z.object({ jsonrpc: z.literal('2.0'), id: uuid, result: z.unknown() }),
  z.object({ jsonrpc: z.literal('2.0'), id: uuid.nullable(), error: errorDetail }),
])
const syncHint = z.object({
  v: z.literal(1),
  type: z.literal('sync.hint'),
  recovery_generation: uuid,
  conversation_id: uuid,
  up_to: sequence,
})

export type Identity = z.infer<typeof sessionInfo>
export type Conversation = z.infer<typeof conversation>
export type WireEvent = z.infer<typeof event>
export type Account = z.infer<typeof account>
export type Device = z.infer<typeof device>
export type AuthResult = z.infer<typeof authResult>
export type MediaMeta = z.infer<typeof mediaMeta>
export type SendContentType = 'text/plain' | 'application/json'
export type AccountCredentials = {
  username: string
  password: string
  device_id: string
  device_name: string
}
export type RegisterCredentials = AccountCredentials & { display_name: string; email?: string }

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024
const MEDIA_DOWNLOAD_CHUNK_BYTES = 2 * 1024 * 1024
const SINGLE_UPLOAD_MAX_BYTES = 384 * 1024
const PREVIEW_REQUEST_MAX_BYTES = 64 * 1024 + 16

const rpcErrorKinds: Partial<Record<number, string>> = {
  [-32001]: 'unauthenticated',
  [-32600]: 'invalid_argument',
  [-32601]: 'unsupported_rpc',
  [-32602]: 'invalid_argument',
  [-32013]: 'payload_too_large',
  [-32029]: 'overloaded',
  [-32053]: 'temporarily_unavailable',
}

const errors: Record<string, string> = {
  invalid_argument: '输入有误或超过长度限制。',
  unsupported_rpc: '当前服务版本尚未提供此功能。',
  unauthenticated: '登录状态或设备令牌无效，请重新登录。',
  device_revoked: '此设备已被撤销。',
  email_taken: '此邮箱已被其他账号使用。',
  identity_in_use: '此 GitHub 身份或 LIM 账号已有其他绑定。',
  login_ticket_expired: '登录凭证已过期或已使用，请重新登录。',
  github_origin: '请在服务配置的公开网址打开 LIM 再使用 GitHub 登录。',
  github_state_invalid: '授权已过期或来自另一个标签页，请从此浏览器重新开始。',
  github_cancelled: 'GitHub 授权未完成，可以重新授权或使用密码登录。',
  github_session_changed: '当前 LIM 账号已切换，请从要绑定的账号重新开始。',
  username_taken: '这个用户名已被使用，请换一个。',
  not_found_or_forbidden: '此会话已不存在或无权操作。',
  recovery_required: '服务已重置，请重新登录。',
  cursor_expired: '部分较早的消息已过期。',
  payload_too_large: '内容过大，超出限制。',
  idempotency_expired: '发送记录已过期，请重新发送。',
  idempotency_conflict: '消息发送状态冲突，请稍后重试。',
  overloaded: '服务繁忙，正在重试。',
  rate_limited: '操作过于频繁，请稍后重试。',
  temporarily_unavailable: '服务暂时不可用，正在重试。',
  network: '网络已断开，正在重连。',
  unsupported_endpoint: '当前服务暂不支持此功能。',
  epoch_conflict: '会话状态已更新，正在同步。',
  rekey_required: '检测到失效设备，请前往会话信息清理后继续发送。',
  identity_changed: '对方的安全码已变更，请前往会话信息重新核验。',
  mls_identity_rekey_required: '有设备需要重新授权并更新成员后才能继续发送。',
  invalid_enrollment: '授权码无效、已过期或不属于此设备。',
  identity_authorization_required: '这台设备需要由已登录的原设备授权。',
  invalid_identity: '设备安全验证失败，请重试。',
  key_packages_unavailable: '对方尚未准备就绪，请对方上线后重试。',
  mls_target_pending: '请先在新设备导入授权码并联网，再点击同步授权。',
  mls_no_devices_to_add: '当前没有待加入此会话的已授权设备。',
  mls_state_unavailable: '此设备暂无法同步此会话，请从原设备重新授权加入。',
  mls_invalid_event: '消息校验失败，已暂停此会话同步。',
  mls_attachment_requires_encryption: '附件保护失败，请重试发送。',
  invalid_response: '收到异常响应，请稍后重试。',
}

export class LimError extends Error {
  readonly kind: string
  readonly retryable: boolean
  readonly sequence: string | undefined

  constructor(kind: string, retryable = false, seq?: string) {
    super(errors[kind] ?? '请求失败，请稍后重试。')
    this.kind = kind
    this.retryable = retryable
    this.sequence = seq
  }
}

export function explain(error: unknown) {
  return error instanceof LimError ? error.message : '操作失败，请重试。'
}

export function sessionEnded(error: unknown) {
  return error instanceof LimError
    && ['unauthenticated', 'device_revoked', 'recovery_required'].includes(error.kind)
}

export function delay(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, milliseconds)
    function abort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

async function request(path: string, token: string | undefined, options: RequestInit, signal: AbortSignal, timeoutMs = 15_000) {
  const headers = new Headers(options.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  let response: Response
  try {
    response = await fetch(path, {
      ...options,
      cache: 'no-store',
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    })
  } catch (error) {
    if (signal.aborted) throw error
    throw new LimError('network', true)
  }
  if (response.ok) return response
  const body = httpError.safeParse(await json(response).catch(() => null))
  if (body.success) throw new LimError(body.data.code, body.data.retryable, body.data.sequence)
  if (response.status === 401) throw new LimError('unauthenticated')
  if (response.status === 405) throw new LimError('unsupported_endpoint')
  if (response.status === 413) throw new LimError('payload_too_large')
  if (response.status === 429) throw new LimError('rate_limited', true)
  if (response.status === 503) throw new LimError('overloaded', true)
  if (response.status >= 500) throw new LimError('temporarily_unavailable', true)
  throw new LimError(response.status === 404 ? 'unsupported_endpoint' : 'invalid_response')
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch (error) {
    if (error instanceof SyntaxError) throw new LimError('invalid_response')
    throw new LimError('network', true)
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value)
  if (!result.success) throw new LimError('invalid_response')
  return result.data
}

type Request = (path: string, options: RequestInit, signal: AbortSignal) => Promise<Response>

async function rpc<T>(
  method: string,
  params: object,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  fetcher: Request,
) {
  const id = crypto.randomUUID()
  const response = await fetcher('/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  }, signal)
  const reply = parse(rpcResponse, await json(response))
  if ('error' in reply) {
    if (reply.id !== id && reply.id !== null) throw new LimError('invalid_response')
    const { code, data } = reply.error
    throw new LimError(data?.name ?? rpcErrorKinds[code] ?? 'rpc_error', data?.retryable, data?.sequence)
  }
  if (reply.id !== id) throw new LimError('invalid_response')
  return parse(schema, reply.result)
}

function publicRpc<T>(method: string, params: object, schema: z.ZodType<T>, signal: AbortSignal) {
  return rpc(method, params, schema, signal, (path, options, currentSignal) => (
    request(path, undefined, options, currentSignal)
  ))
}

const loginProof = z.object({ ticket: token, username: z.string(), handle: z.string() })
const providerSettings = z.object({ email: z.boolean(), passkey_origin: z.url().optional(), github: z.object({
  authorize_url: z.url(), client_id: z.string(), redirect_uri: z.url(),
}).optional() })
const loginMethods = z.object({ email: z.string(), has_password: z.boolean(), github_handle: z.string() })
export type Providers = z.infer<typeof providerSettings>
export type LoginProof = z.infer<typeof loginProof>
export type LoginMethods = z.infer<typeof loginMethods>
export type PasskeyOperation = 'register' | 'login'

const passkeyOptions = z.object({
  challenge: z.string().regex(/^[0-9a-f]{64}$/), rp_id: z.string().min(1),
  user_id_base64: z.base64().optional(), username: z.string().optional(),
})

export function providers(signal: AbortSignal) {
  return publicRpc('auth.providers', {}, providerSettings, signal)
}

export function beginPasskey(operation: PasskeyOperation, signal: AbortSignal) {
  return publicRpc('account.passkey.begin', { operation }, passkeyOptions, signal)
}

export function finishPasskey(params: {
  operation: PasskeyOperation
  device_id: string
  device_name: string
  credential_id_base64: string
  client_data_base64: string
  authenticator_data_base64: string
} & ({ algorithm: number } | { user_id_base64: string; signature_base64: string }), signal: AbortSignal) {
  return publicRpc('account.passkey.finish', params, authResult, signal)
}

export function provePassword(username: string, password: string, signal: AbortSignal) {
  return publicRpc('account.password.prove', { username, password }, loginProof, signal)
}

export function loginTicket(ticket: string, device_id: string, device_name: string, username: string | undefined, signal: AbortSignal) {
  return publicRpc('account.ticket.login', { ticket, device_id, device_name, username }, authResult, signal)
}

export async function exchangeGithub(code: string, verifier: string, signal: AbortSignal) {
  const response = await request('/v1/auth/github/exchange', undefined, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, verifier }),
  }, signal)
  return parse(loginProof, await json(response))
}

export function register(credentials: RegisterCredentials, signal: AbortSignal) {
  return publicRpc('account.register', credentials, authResult, signal)
}

export function login(credentials: AccountCredentials, signal: AbortSignal) {
  return publicRpc('account.login', credentials, authResult, signal)
}

export function refresh(refresh_token: string, signal: AbortSignal) {
  return publicRpc('account.refresh', { refresh_token }, authResult, signal)
}

export class LimClient {
  #token: string
  #refreshing?: Promise<string>
  #ice?: { generation: string; expires: number; servers: RTCIceServer[] }
  #grpcEnabled = false
  readonly #mediaUploads = new WeakMap<Blob, MediaUpload>()
  #backgroundMediaLimit = 2
  readonly #refresh: ((signal: AbortSignal) => Promise<string>) | undefined

  constructor(token: string, refreshAccess?: (signal: AbortSignal) => Promise<string>) {
    this.#token = token
    this.#refresh = refreshAccess
  }

  get accessToken() { return this.#token }

  async refreshAccess(signal: AbortSignal, rejected = this.#token) {
    signal.throwIfAborted()
    if (rejected !== this.#token) return this.#token
    if (!this.#refresh) throw new LimError('unauthenticated')
    // One aborted HTTP request must not cancel rotation requested by other HTTP or WS consumers.
    this.#refreshing ??= this.#refresh(AbortSignal.timeout(15_000)).then((token) => {
      this.#token = token
      return token
    }).finally(() => { this.#refreshing = undefined })
    const next = await this.#refreshing
    signal.throwIfAborted()
    return next
  }

  setAccessToken(token: string) {
    this.#token = token
  }

  setCallActive(active: boolean) {
    this.#backgroundMediaLimit = active ? 1 : 2
  }

  async #request(path: string, options: RequestInit, signal: AbortSignal, timeoutMs = 15_000) {
    const token = this.#token
    try {
      return await request(path, token, options, signal, timeoutMs)
    } catch (error) {
      if (!this.#refresh || !(error instanceof LimError) || error.kind !== 'unauthenticated') throw error
      const renewed = await this.refreshAccess(signal, token)
      return await request(path, renewed, options, signal, timeoutMs)
    }
  }

  private rpc<T>(method: string, params: object, schema: z.ZodType<T>, signal: AbortSignal) {
    return rpc(method, params, schema, signal, (path, options, currentSignal) => (
      this.#request(path, options, currentSignal)
    ))
  }

  async #grpc<In extends DescMessage, Out extends DescMessage>(
    method: string, input: In, output: Out, value: MessageInitShape<In>, signal: AbortSignal,
  ) {
    const { create, fromBinary, toBinary } = await import('@bufbuild/protobuf')
    const body = encodeGrpcMessage(toBinary(input, create(input, value)))
    const call = async () => {
      const headers = new Headers({ 'Content-Type': GRPC_WEB, 'X-Grpc-Web': '1' })
      if (typeof DecompressionStream !== 'undefined') headers.set('grpc-accept-encoding', 'gzip')
      const response = await this.#request(`/lim.rpc.v1.Chat/${method}`, { method: 'POST', headers, body }, signal)
      const bytes = await decodeGrpcReply(response, signal)
      try {
        return fromBinary(output, bytes)
      } catch {
        throw new LimError('invalid_response')
      }
    }
    const token = this.#token
    try {
      try {
        return await call()
      } catch (error) {
        if (!this.#refresh || !(error instanceof LimError) || error.kind !== 'unauthenticated') throw error
        await this.refreshAccess(signal, token)
        return await call()
      }
    } catch (error) {
      if (!(error instanceof LimError) || error.kind !== 'unsupported_endpoint') throw error
      this.#grpcEnabled = false
      return undefined
    }
  }

  loginMethods(generation: string, signal: AbortSignal) {
    return this.rpc('account.logins', { generation }, loginMethods, signal)
  }

  setEmail(generation: string, email: string, signal: AbortSignal) {
    return this.rpc('account.email.set', { generation, email }, loginMethods, signal)
  }

  setGithub(generation: string, ticket: string | undefined, signal: AbortSignal) {
    return this.rpc(ticket ? 'account.github.link' : 'account.github.unlink', { generation, ticket }, loginMethods, signal)
  }

  markRead(generation: string, conversation_id: string, through: string, signal: AbortSignal) {
    return this.rpc('conversation.read', { generation, conversation_id, through }, z.object({ read_seq: sequence }), signal)
  }

  identify(signal: AbortSignal) {
    return this.rpc('session.info', {}, sessionInfo, signal)
  }

  logout(signal: AbortSignal) {
    return this.rpc('account.logout', {}, z.object({ ok: z.literal(true) }), signal)
  }

  searchAccounts(generation: string, query: string, signal: AbortSignal) {
    return this.rpc('account.search', { generation, query }, z.object({ users: z.array(account) }), signal)
  }

  listContacts(generation: string, signal: AbortSignal) {
    return this.rpc('contact.list', { generation }, z.object({ contacts: z.array(contactEntry) }), signal)
  }

  async #optionalRpc<T>(method: string, params: object, schema: z.ZodType<T>, signal: AbortSignal) {
    try {
      return await this.rpc(method, params, schema, signal)
    } catch (error) {
      if (error instanceof LimError && error.kind === 'unsupported_rpc') return null
      throw error
    }
  }

  updateContact(generation: string, account_id: string, patch: ContactPatch, signal: AbortSignal) {
    const input = contactPatch.safeParse(patch)
    if (!input.success) throw new LimError('invalid_argument')
    return this.rpc('contact.update', { generation, account_id, ...input.data },
      z.object({ contact: contactEntry }), signal)
  }

  sendContactRequest(generation: string, account_id: string, note: string | undefined, signal: AbortSignal) {
    if (!contactText(CONTACT_TEXT_LIMITS.note).optional().safeParse(note).success) {
      throw new LimError('invalid_argument')
    }
    return this.rpc('contact.request.send', { generation, account_id, note },
      requestReply.extend({ auto_accepted: z.boolean().optional() }), signal)
  }

  listContactRequests(generation: string, signal: AbortSignal) {
    return this.#optionalRpc('contact.request.list', { generation },
      z.object({ incoming: z.array(contactRequest), outgoing: z.array(contactRequest) }), signal)
  }

  respondContactRequest(generation: string, request_id: string, action: 'accept' | 'reject', signal: AbortSignal) {
    return this.rpc('contact.request.respond', { generation, request_id, action }, requestReply, signal)
  }

  blockContact(generation: string, account_id: string, signal: AbortSignal) {
    return this.rpc('contact.block', { generation, account_id }, ok, signal)
  }

  unblockContact(generation: string, account_id: string, signal: AbortSignal) {
    return this.rpc('contact.unblock', { generation, account_id }, ok, signal)
  }

  listBlocks(generation: string, signal: AbortSignal) {
    return this.#optionalRpc('contact.blocks', { generation }, z.object({ blocks: z.array(account) }), signal)
  }

  getAccountPrefs(generation: string, signal: AbortSignal) {
    return this.#optionalRpc('account.prefs.get', { generation }, accountPrefs, signal)
  }

  setAccountPrefs(generation: string, patch: Partial<AccountPrefs>, signal: AbortSignal) {
    const { direct_policy, call_policy } = patch
    return this.rpc('account.prefs.set', { generation, direct_policy, call_policy }, accountPrefs, signal)
  }

  addContact(generation: string, account_id: string, signal: AbortSignal) {
    return this.rpc('contact.add', { generation, account_id }, z.object({ contact: contactEntry }), signal)
  }

  removeContact(generation: string, account_id: string, signal: AbortSignal) {
    return this.rpc('contact.remove', { generation, account_id }, ok, signal)
  }

  async iceServers(generation: string, signal: AbortSignal): Promise<RTCIceServer[]> {
    signal.throwIfAborted()
    if (this.#ice?.generation === generation && performance.now() < this.#ice.expires) return this.#ice.servers
    try {
      const started = performance.now()
      const response = await this.#request('/v1/rtc/ice-servers', {
        headers: { 'LIM-Generation': generation, Accept: 'application/json' },
      }, signal)
      if (response.headers.get('Content-Type')?.includes('text/html')) return []
      const { ice_servers: servers, ttl_seconds: lifetime } = parse(iceConfig, await json(response))
      signal.throwIfAborted()
      this.#ice = { generation, expires: started + Math.max(0, lifetime - 30) * 1000, servers }
      return servers
    } catch (error) {
      if (error instanceof LimError && ['unsupported_endpoint', 'not_found'].includes(error.kind)) return []
      throw error
    }
  }

  startConversation(generation: string, account_ids: string[], title: string | undefined, signal: AbortSignal) {
    return this.rpc('conversation.start', {
      generation, account_ids, ...(title ? { title } : {}),
    }, conversation, signal)
  }

  listDevices(generation: string, signal: AbortSignal) {
    return this.rpc('device.list', { generation }, z.object({ devices: z.array(device) }), signal)
  }

  removeDevice(generation: string, device_id: string, signal: AbortSignal) {
    return this.rpc('device.remove', { generation, device_id }, z.object({ ok: z.literal(true) }), signal)
  }

  async conversations(generation: string, signal: AbortSignal) {
    if (this.#grpcEnabled) {
      const { ListRequestSchema, ListReplySchema } = await import('./generated/lim_rpc_pb')
      const entries: Conversation[] = []
      let cursor: string | undefined
      do {
        const page = await this.#grpc('ListConversations', ListRequestSchema, ListReplySchema, {
          generation: encodeRpcId(generation), after: cursor ? encodeRpcId(cursor) : undefined,
        }, signal)
        if (!page) break
        if (decodeRpcId(page.generation) !== generation) throw new LimError('recovery_required')
        const next = page.nextAfter.length ? decodeRpcId(page.nextAfter) : undefined
        if (next && cursor && next <= cursor) throw new LimError('invalid_response')
        for (const room of page.conversations) {
          const group = room.groupInstance.length ? decodeRpcId(room.groupInstance) : undefined
          entries.push(parse(conversation, {
            conversation_id: decodeRpcId(room.id), after: room.after.toString(),
            last_seq: room.lastSequence.toString(), read_seq: room.readSequence.toString(),
            profile: group ? 'mls' : 'host', group_instance_id: group, epoch: room.epoch?.toString(),
            rekey_required: group ? room.rekeyRequired : undefined, title: room.kind ? room.title : undefined,
            kind: room.kind || undefined, members: room.kind ? room.members.map((member) => ({
              account: decodeRpcId(member.id), username: member.username, display_name: member.displayName,
            })) : undefined,
          }))
        }
        if (!next) return entries
        cursor = next
      } while (cursor)
    }
    try {
      return (await this.catalog(generation, signal)).conversations
    } catch (error) {
      if (!(error instanceof LimError) || error.kind !== 'unsupported_endpoint') throw error
    }
    const result: Conversation[] = []
    let after: string | undefined
    do {
      const page = await this.rpc('conversation.list', { generation, after }, directoryPage, signal)
      if (page.next_after && after && page.next_after <= after) throw new LimError('invalid_response')
      result.push(...page.conversations)
      after = page.next_after ?? undefined
    } while (after)
    return result
  }

  async events(generation: string, room: string, after: string, upTo: string | undefined, signal: AbortSignal) {
    const page = await this.rpc('conversation.events', {
      generation, conversation_id: room, after, up_to: upTo,
    }, eventPage, signal)
    let cursor = BigInt(after)
    for (const item of page.events) {
      cursor += 1n
      if (BigInt(item.seq) !== cursor) throw new LimError('invalid_response')
    }
    if ((upTo !== undefined && page.up_to !== upTo)
      || BigInt(page.next_after) !== cursor || BigInt(page.up_to) < cursor
      || (page.next_after === after && page.up_to !== after)) {
      throw new LimError('invalid_response')
    }
    return page
  }

  async eventsBinary(generation: string, room: string, after: string, upTo: string | undefined, signal: AbortSignal) {
    if (this.#grpcEnabled) {
      const { Content, ReadRequestSchema, ReadReplySchema } = await import('./generated/lim_rpc_pb')
      const page = await this.#grpc('ReadEvents', ReadRequestSchema, ReadReplySchema, {
        generation: encodeRpcId(generation), conversation: encodeRpcId(room),
        after: BigInt(after), upTo: upTo === undefined ? undefined : BigInt(upTo),
      }, signal)
      if (page) {
        if (decodeRpcId(page.generation) !== generation) throw new LimError('recovery_required')
        if (decodeRpcId(page.conversation) !== room || page.events.length > 100) throw new LimError('invalid_response')
        const kinds: Partial<Record<number, EventHeader['content_type']>> = {
          [Content.TEXT]: 'text/plain', [Content.JSON]: 'application/json',
          [Content.BINARY]: 'application/octet-stream', [Content.MLS]: 'mls',
        }
        const events = page.events.map((item): BinaryEvent => ({
          header: parse(eventHeader, {
            v: 1, type: item.mlsCommit ? 'event.mls_commit' : 'event.message',
            recovery_generation: generation, conversation_id: room, conversation_seq: item.sequence.toString(),
            device_id: decodeRpcId(item.senderDevice), account_id: decodeRpcId(item.senderAccount),
            username: item.username, display_name: item.displayName,
            client_message_id: decodeRpcId(item.clientMessageId), created_at: Number(item.createdAt),
            profile: item.content === Content.MLS ? 'mls' : 'host', content_type: kinds[item.content],
            group_instance_id: item.groupInstance.length ? decodeRpcId(item.groupInstance) : undefined,
            epoch: item.epoch?.toString(),
          }),
          payload: item.payload as Uint8Array<ArrayBuffer>,
        }))
        return this.#validatedPage(events, generation, room, after, upTo, parse(sequence, page.upTo.toString()))
      }
    }
    const query = new URLSearchParams({ after_seq: after })
    if (upTo !== undefined) query.set('up_to', upTo)
    const response = await this.#request(`/v1/conversations/${room}/events?${query}`, {
      headers: { 'LIM-Generation': generation, Accept: 'application/vnd.lim.events' },
    }, signal)
    const mime = response.headers.get('Content-Type')?.split(';')[0].trim()
    if (mime === 'text/html' || mime === 'application/json') throw new LimError('unsupported_endpoint')
    if (mime !== 'application/vnd.lim.events') throw new LimError('invalid_response')
    if (response.headers.get('LIM-Generation') !== generation) throw new LimError('recovery_required')
    const high = parse(sequence, response.headers.get('LIM-Up-To'))
    const events = unpackEventPage(await response.arrayBuffer().catch(() => { throw new LimError('network', true) }))
    return this.#validatedPage(events, generation, room, after, upTo, high)
  }

  #validatedPage(events: BinaryEvent[], generation: string, room: string, after: string, upTo: string | undefined, high: string) {
    let next = BigInt(after)
    for (const { header } of events) {
      next += 1n
      if (header.recovery_generation !== generation || header.conversation_id !== room
        || BigInt(header.conversation_seq) !== next) throw new LimError('invalid_response')
    }
    if ((upTo !== undefined && high !== upTo) || BigInt(high) < next
      || (next === BigInt(after) && high !== after)) throw new LimError('invalid_response')
    return { events, up_to: high, next_after: next.toString() }
  }

  async sendBinary(header: SendRecord, payload: Uint8Array, signal: AbortSignal) {
    if (this.#grpcEnabled) {
      const { Content, SendRequestSchema, SendReplySchema } = await import('./generated/lim_rpc_pb')
      const reply = await this.#grpc('SendMessage', SendRequestSchema, SendReplySchema, {
        generation: encodeRpcId(header.recovery_generation), conversation: encodeRpcId(header.conversation_id),
        clientMessageId: encodeRpcId(header.client_message_id), payload,
        content: header.profile === 'mls' ? Content.MLS : header.content_type === 'text/plain' ? Content.TEXT : Content.JSON,
        groupInstance: header.profile === 'mls' ? encodeRpcId(header.group_instance_id) : undefined,
        epoch: header.profile === 'mls' ? BigInt(header.epoch) : undefined,
      }, signal)
      if (reply) {
        if (decodeRpcId(reply.generation) !== header.recovery_generation || decodeRpcId(reply.conversation) !== header.conversation_id) {
          throw new LimError('invalid_response')
        }
        return parse(receipt, { seq: reply.sequence.toString(), replayed: reply.replayed })
      }
    }
    const response = await this.#request(`/v1/conversations/${header.conversation_id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.lim.record', 'LIM-Generation': header.recovery_generation },
      body: packRecord(header, payload),
    }, signal)
    if (response.headers.get('Content-Type')?.includes('text/html')) throw new LimError('unsupported_endpoint')
    const reply = parse(binaryReceipt, await json(response))
    if (reply.recovery_generation !== header.recovery_generation
      || reply.conversation_id !== header.conversation_id || reply.request_id !== header.request_id) {
      throw new LimError('invalid_response')
    }
    return { seq: reply.conversation_seq, replayed: reply.replayed }
  }

  private async rest<T>(path: string, generation: string, schema: z.ZodType<T>, signal: AbortSignal, body?: object) {
    const response = await this.#request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'LIM-Generation': generation, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, signal)
    if (response.headers.get('Content-Type')?.includes('text/html')) throw new LimError('unsupported_endpoint')
    return parse(schema, await json(response))
  }

  async catalog(generation: string, signal: AbortSignal) {
    const response = await this.#request('/v1/sync/catalog', {
      headers: { 'LIM-Generation': generation, 'Content-Type': 'application/json' },
    }, signal)
    if (response.headers.get('Content-Type')?.includes('text/html')) throw new LimError('unsupported_endpoint')
    const catalog = parse(z.object({ conversations: z.array(conversation) }), await json(response))
    this.#grpcEnabled = response.headers.get('LIM-RPC-Transport') === 'grpc-web'
    return catalog
  }

  registerIdentity(generation: string, identity: PublishedIdentity, signal: AbortSignal) {
    return this.rest('/v1/identity', generation, z.object({ ok: z.literal(true) }), signal, identity)
  }

  accountIdentity(generation: string, accountId: string, signal: AbortSignal) {
    return this.rest(`/v1/accounts/${accountId}/identity`, generation, identityDirectory, signal)
  }

  uploadKeyPackages(generation: string, packages: {
    id: string; cipher_suite: number; package_base64: string; expires_at: number
  }[], signal: AbortSignal) {
    return this.rest('/v1/key-packages', generation,
      z.object({ uploaded: z.number().int().nonnegative(), available: z.number().int().nonnegative() }),
      signal, { packages })
  }

  claimKeyPackages(generation: string, account_ids: string[], signal: AbortSignal) {
    return this.rest('/v1/key-packages/claim', generation, claimedPackages, signal, { account_ids })
  }

  createConversation(generation: string, body: ConversationRequest, signal: AbortSignal) {
    if (body.profile === 'mls') {
      const { profile, client_create_key, account_ids, group_instance_id, welcomes } = body
      return this.rest('/v1/conversations', generation, conversation, signal,
        { profile, client_create_key, account_ids, group_instance_id, welcomes })
    }
    return this.rest('/v1/conversations', generation, conversation, signal, body)
  }

  commit(generation: string, room: string, body: CommitRequest, signal: AbortSignal) {
    return this.rest(`/v1/conversations/${room}/commits`, generation, z.object({
      seq: sequence, epoch: sequence, rekey_required: z.boolean(), replayed: z.boolean(),
    }), signal, body)
  }

  welcomes(generation: string, room: string, signal: AbortSignal) {
    return this.rest(`/v1/conversations/${room}/welcome`, generation, z.object({ welcomes: z.array(welcome) }), signal)
  }

  async wait(generation: string, room: string, after: string, signal: AbortSignal) {
    const response = await this.#request(`/v1/conversations/${room}/wait?after_seq=${after}`, {
      headers: { 'LIM-Generation': generation },
    }, signal)
    if (response.headers.get('LIM-Generation') !== generation) throw new LimError('recovery_required')
    if (response.status === 204) return false
    const hint = parse(syncHint, await json(response))
    if (hint.recovery_generation !== generation || hint.conversation_id !== room
      || BigInt(hint.up_to) <= BigInt(after)) {
      throw new LimError('invalid_response')
    }
    return true
  }

  send(
    generation: string,
    room: string,
    id: string,
    text: string,
    signal: AbortSignal,
    content_type: SendContentType = 'text/plain',
  ) {
    return this.rpc('message.send', {
      generation,
      conversation_id: room,
      client_message_id: id,
      content_type,
      text,
    }, receipt, signal)
  }

  async uploadMedia(
    generation: string,
    room: string,
    blob: Blob,
    filename: string,
    mimeType: string,
    signal: AbortSignal,
    onProgress?: (percent: number) => void,
  ): Promise<MediaMeta> {
    if (blob.size === 0) throw new LimError('invalid_argument')
    if (blob.size > MAX_MEDIA_BYTES) throw new LimError('payload_too_large')
    const safeMime = mimeType || blob.type || 'application/octet-stream'

    if (blob.size <= SINGLE_UPLOAD_MAX_BYTES) {
      onProgress?.(20)
      const response = await this.#request(`/v1/conversations/${room}/media`, {
        method: 'POST',
        headers: {
          'LIM-Generation': generation,
          'Content-Type': safeMime,
          'X-LIM-Filename': encodeURIComponent(filename),
        },
        body: blob,
      }, signal, 30_000)
      onProgress?.(100)
      return parse(mediaMeta, await json(response))
    }

    const uploads = `/v1/conversations/${room}/media-uploads`
    const uploadKey = JSON.stringify([generation, room, filename, safeMime])
    let transfer = this.#mediaUploads.get(blob)
    const resume = transfer?.key === uploadKey
    if (!transfer || !resume) {
      const initResp = await this.#request(uploads, {
        method: 'POST',
        headers: { 'LIM-Generation': generation, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mime_type: safeMime, filename }),
      }, signal)
      transfer = { key: uploadKey, session: parse(mediaInit, await json(initResp)), received: new Set() }
      this.#mediaUploads.set(blob, transfer)
    }
    const { session, received } = transfer
    if (blob.size > session.max_bytes) throw new LimError('payload_too_large')
    const chunkSize = Math.min(session.chunk_size, SINGLE_UPLOAD_MAX_BYTES)
    const totalChunks = Math.ceil(blob.size / chunkSize)
    if (totalChunks > 64) throw new LimError('payload_too_large')
    const path = `${uploads}/${session.media_id}`
    if (resume && session.resume) {
      const response = await this.#request(path, { headers: { 'LIM-Generation': generation } }, signal)
      const progress = parse(mediaUploadProgress, await json(response))
      if (progress.received.some((index) => index >= totalChunks)
        || new Set(progress.received).size !== progress.received.length
        || (progress.complete && progress.received.length !== totalChunks)) throw new LimError('invalid_response')
      received.clear()
      progress.received.forEach((index) => received.add(index))
    }
    let next = 0
    const group = new AbortController()
    const active = AbortSignal.any([signal, group.signal])
    const sendChunks = async () => {
      try {
        while (next < totalChunks) {
          active.throwIfAborted()
          const index = next++
          if (received.has(index)) continue
          const start = index * chunkSize
          const chunk = blob.slice(start, Math.min(blob.size, start + chunkSize))
          for (let attempt = 0;; attempt += 1) {
            try {
              await this.#request(`${path}/chunks/${index}`, {
                method: 'PUT',
                headers: { 'LIM-Generation': generation, 'Content-Type': 'application/octet-stream' },
                body: chunk,
              }, active, 30_000)
              break
            } catch (error) {
              if (attempt >= 2 || !(error instanceof LimError) || !error.retryable) throw error
              await delay(200 * 2 ** attempt, active)
            }
          }
          received.add(index)
          onProgress?.(Math.round(received.size / totalChunks * 95))
        }
      } catch (error) {
        group.abort(error)
        throw error
      }
    }
    if (received.size) onProgress?.(Math.round(received.size / totalChunks * 95))
    const workers = Array.from({ length: Math.min(this.#backgroundMediaLimit, totalChunks - received.size) }, sendChunks)
    await Promise.allSettled(workers)
    active.throwIfAborted()

    const doneResp = await this.#request(`${path}/complete`, {
      method: 'POST',
      headers: {
        'LIM-Generation': generation,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ chunks: totalChunks }),
    }, signal)
    const media = parse(mediaMeta, await json(doneResp))
    if (media.media_id !== session.media_id || media.conversation_id !== room || media.size !== blob.size) {
      throw new LimError('invalid_response')
    }
    this.#mediaUploads.delete(blob)
    onProgress?.(100)
    return media
  }

  async #readMediaRange(
    generation: string, room: string, mediaId: string, offset: number, endRequested: number,
    signal: AbortSignal, maxBytes: number, total?: number, allowFull = false,
  ) {
    const response = await this.#request(`/v1/conversations/${room}/media/${mediaId}`, {
      method: 'GET', cache: 'no-store',
      priority: maxBytes <= PREVIEW_REQUEST_MAX_BYTES ? 'low' : 'auto',
      headers: { 'LIM-Generation': generation, Range: `bytes=${offset}-${endRequested}` },
    }, signal, 60_000)
    try {
      const type = response.headers.get('Content-Type') ?? ''
      if (allowFull && response.status === 200) {
        if (Number(response.headers.get('Content-Length')) > maxBytes) throw new LimError('invalid_response')
        const bytes = await response.arrayBuffer()
        if (bytes.byteLength > maxBytes) throw new LimError('invalid_response')
        return { bytes, size: bytes.byteLength, type }
      }
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '')
      if (response.status !== 206 || !range) throw new LimError('invalid_response')
      const start = Number(range[1])
      const end = Number(range[2])
      const size = Number(range[3])
      if (start !== offset || size < 1 || size > maxBytes || (total !== undefined && size !== total)
        || end !== Math.min(endRequested, size - 1)) throw new LimError('invalid_response')
      const bytes = await response.arrayBuffer()
      if (bytes.byteLength !== end - start + 1) throw new LimError('invalid_response')
      return { bytes, size, type }
    } finally {
      if (response.body && !response.bodyUsed) void response.body.cancel().catch(() => undefined)
    }
  }

  async fetchMediaRange(
    generation: string, room: string, mediaId: string, offset: number, length: number,
    total: number, signal: AbortSignal,
  ) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || !Number.isSafeInteger(total)
      || offset < 0 || length < 1 || length > MEDIA_DOWNLOAD_CHUNK_BYTES || total > MAX_MEDIA_BYTES
      || offset + length > total) throw new LimError('invalid_argument')
    const end = offset + length - 1
    return (await this.#readMediaRange(generation, room, mediaId, offset, end, signal, total, total)).bytes
  }

  async fetchMedia(generation: string, room: string, mediaId: string, signal: AbortSignal, maxBytes = MAX_MEDIA_BYTES): Promise<Blob> {
    const parts: ArrayBuffer[] = []
    let total: number | undefined
    let type = ''
    let offset = 0
    do {
      const endRequested = Math.min(offset + MEDIA_DOWNLOAD_CHUNK_BYTES, total ?? maxBytes) - 1
      const { bytes, size, type: partType } = await this.#readMediaRange(
        generation, room, mediaId, offset, endRequested, signal, maxBytes, total, offset === 0,
      )
      if (offset === 0) type = partType
      parts.push(bytes)
      total = size
      offset += bytes.byteLength
    } while (offset < total)
    return new Blob(parts, { type })
  }
}

export function decodeBody(item: WireEvent) {
  return decodePayload(item.content_type, fromBase64(item.payload_base64))
}

export function decodePayload(contentType: WireEvent['content_type'], bytes: Uint8Array) {
  if (contentType === 'application/octet-stream') return `二进制内容 · ${bytes.length} B`
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return '无法显示此消息内容。'
  }
}

export function fromBase64(value: string) {
  const decoded = atob(value)
  const bytes = new Uint8Array(decoded.length)
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
  return bytes
}

export function toBase64(bytes: Uint8Array) {
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)))
  }
  return btoa(chunks.join(''))
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
const encoder = new TextEncoder()
const MAX_HEADER_BYTES = 64 * 1024

export function unpackEventPage(buffer: ArrayBuffer): BinaryEvent[] {
  const view = new DataView(buffer)
  const events: BinaryEvent[] = []
  let offset = 0
  while (offset < view.byteLength) {
    if (view.byteLength - offset < 8) throw new LimError('invalid_response')
    const recordLength = view.getUint32(offset)
    const headerLength = view.getUint32(offset + 4)
    const end = offset + 4 + recordLength
    if (end > view.byteLength || headerLength === 0 || headerLength > MAX_HEADER_BYTES
      || recordLength < 4 + headerLength) throw new LimError('invalid_response')
    const payloadOffset = offset + 8 + headerLength
    let value: unknown
    try {
      value = JSON.parse(utf8.decode(new Uint8Array(buffer, offset + 8, headerLength)))
    } catch {
      throw new LimError('invalid_response')
    }
    events.push({
      header: parse(eventHeader, value),
      payload: new Uint8Array(buffer, payloadOffset, end - payloadOffset),
    })
    offset = end
  }
  return events
}

export function packRecord(header: object, payload: Uint8Array): ArrayBuffer {
  const bytes = encoder.encode(JSON.stringify(header))
  if (bytes.length > MAX_HEADER_BYTES) throw new LimError('payload_too_large')
  const buffer = new ArrayBuffer(4 + bytes.length + payload.length)
  new DataView(buffer).setUint32(0, bytes.length)
  const record = new Uint8Array(buffer)
  record.set(bytes, 4)
  record.set(payload, 4 + bytes.length)
  return buffer
}
