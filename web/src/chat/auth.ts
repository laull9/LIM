import { authResult, LimError, login, loginTicket, provePassword, refresh, register, uuid } from './protocol'
import type { AuthResult, Identity, LoginProof } from './protocol'

export const AUTH_STORAGE_KEY = 'lim.account.v1'
const DEVICE_STORAGE_KEY = 'lim.device.v1'
const accountDevices = new Map<string, string>()

export function identityFromAuth(auth: AuthResult): Identity {
  return {
    generation: auth.generation,
    account: auth.account,
    device: auth.device,
    username: auth.username,
    display_name: auth.display_name,
  }
}

export function loadSavedAuth(): AuthResult | null {
  try {
    const value = localStorage.getItem(AUTH_STORAGE_KEY)
    if (!value) return null
    const parsed = authResult.safeParse(JSON.parse(value))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function saveAuth(value: AuthResult) {
  rememberAccountDevice(value)
  try {
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(value))
  } catch {
    // 浏览器禁用存储时仍保留当前标签页的内存登录。
  }
}

export function clearSavedAuth(expected?: AuthResult) {
  try {
    const current = loadSavedAuth()
    if (expected && current && current.refresh_token !== expected.refresh_token) return
    localStorage.removeItem(AUTH_STORAGE_KEY)
  } catch {
    // 内存身份仍由调用方清理。
  }
}

function readDevice(key: string) {
  try {
    const saved = localStorage.getItem(key)
    if (saved && uuid.safeParse(saved).success) return saved
  } catch {
    // The current tab can still reuse a device when persistent storage is disabled.
  }
  return accountDevices.get(key)
}

export function rememberAccountDevice({ account, username, device }: Pick<AuthResult, 'account' | 'username' | 'device'>) {
  const keys = [`${DEVICE_STORAGE_KEY}.${username.toLowerCase()}`, `${DEVICE_STORAGE_KEY}.account.${account}`]
  for (const key of keys) accountDevices.set(key, device)
  try {
    for (const key of keys) localStorage.setItem(key, device)
    if (localStorage.getItem(DEVICE_STORAGE_KEY) === device) localStorage.removeItem(DEVICE_STORAGE_KEY)
  } catch {
    // Keep the binding in memory for this tab.
  }
}

export function connectWithAccountDevice(
  account: string, connect: (device: string) => Promise<AuthResult>, signal: AbortSignal,
) {
  const key = `${DEVICE_STORAGE_KEY}.account.${account}`
  async function finish() {
    signal.throwIfAborted()
    const auth = await connect(readDevice(key) ?? crypto.randomUUID())
    rememberAccountDevice(auth)
    return auth
  }
  return navigator.locks ? navigator.locks.request(key, { signal }, finish) : finish()
}

export function validEmail(value: string) {
  const parts = value.split('@')
  if (parts.length !== 2 || value.length > 254) return false
  const [local, domain] = parts
  const labels = domain.split('.')
  return local.length > 0 && local.length <= 64 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local)
    && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..') && labels.length >= 2
    && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

export async function finishLoginTicket(proof: LoginProof, newUsername: string | undefined, signal: AbortSignal) {
  const accountName = proof.username || newUsername
  if (!accountName) throw new LimError('invalid_argument')
  const key = `${DEVICE_STORAGE_KEY}.${accountName.toLowerCase()}`
  async function finish() {
    signal.throwIfAborted()
    const known = proof.username && readDevice(key)
    const legacy = proof.username && !known && readDevice(DEVICE_STORAGE_KEY)
    if (legacy) {
      try {
        const result = await loginTicket(proof.ticket, legacy, browserDeviceName(), undefined, signal)
        rememberAccountDevice(result)
        return result
      } catch (error) {
        if (!(error instanceof LimError) || error.kind !== 'unauthenticated') throw error
      }
    }
    const auth = await loginTicket(proof.ticket, known || crypto.randomUUID(), browserDeviceName(), newUsername, signal)
    rememberAccountDevice(auth)
    return auth
  }
  return navigator.locks ? navigator.locks.request(key, { signal }, finish) : finish()
}

export async function connectAccount(
  username: string, password: string, displayName: string | undefined, signal: AbortSignal, email?: string,
) {
  if (displayName === undefined && username.includes('@')) {
    return finishLoginTicket(await provePassword(username, password, signal), undefined, signal)
  }
  const key = `${DEVICE_STORAGE_KEY}.${username.toLowerCase()}`
  const common = { username, password, device_name: browserDeviceName() }
  async function connect() {
    signal.throwIfAborted()
    const known = readDevice(key)
    // A signed-out v1 installation has a device UUID but no record of its owner.
    const legacy = !known && displayName === undefined ? readDevice(DEVICE_STORAGE_KEY) : undefined
    if (legacy) {
      try {
        const auth = await login({ ...common, device_id: legacy }, signal)
        rememberAccountDevice(auth)
        return auth
      } catch (error) {
        if (!(error instanceof LimError) || error.kind !== 'unauthenticated') throw error
        signal.throwIfAborted()
      }
    }
    const credentials = { ...common, device_id: known ?? crypto.randomUUID() }
    const auth = displayName === undefined
      ? await login(credentials, signal)
      : await register({ ...credentials, display_name: displayName, email: email || undefined }, signal)
    rememberAccountDevice(auth)
    return auth
  }
  return navigator.locks ? navigator.locks.request(key, { signal }, connect) : connect()
}

export function browserDeviceName() {
  const agent = navigator.userAgent
  const browser = /Edg\/[\d.]+/.test(agent) ? 'Edge'
    : /Firefox\/[\d.]+/.test(agent) ? 'Firefox'
      : /Chrome\/[\d.]+/.test(agent) ? 'Chrome'
        : /Safari\/[\d.]+/.test(agent) ? 'Safari' : '浏览器'
  const platform = /iPhone|iPad/.test(agent) ? 'iOS'
    : /Android/.test(agent) ? 'Android'
      : /macOS|Macintosh/.test(agent) ? 'macOS'
        : /Windows/.test(agent) ? 'Windows'
          : /Linux/.test(agent) ? 'Linux' : '未知系统'
  return `${browser} · ${platform}`
}

/** 同源标签页通过 Web Locks 串行轮换，旧 refresh token 不会并发重放。 */
export async function rotateAuth(saved: AuthResult, signal: AbortSignal): Promise<AuthResult> {
  async function rotate() {
    signal.throwIfAborted()
    const stored = loadSavedAuth()
    const latest = stored ?? saved
    if (latest.account !== saved.account || latest.device !== saved.device) throw new LimError('unauthenticated')
    if (latest.refresh_token !== saved.refresh_token) return latest
    const next = await refresh(saved.refresh_token, signal)
    if (loadSavedAuth()?.refresh_token !== stored?.refresh_token) throw new LimError('unauthenticated')
    saveAuth(next)
    return next
  }
  if (navigator.locks) {
    return navigator.locks.request(`lim-auth-refresh:${saved.device}`, { mode: 'exclusive' }, rotate)
  }
  return rotate()
}
