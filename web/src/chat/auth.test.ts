import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearSavedAuth, connectAccount, loadSavedAuth, rotateAuth, saveAuth } from './auth'
import * as protocol from './protocol'

const generation = crypto.randomUUID()
const account = crypto.randomUUID()
const signal = new AbortController().signal

function auth(username: string, device: string): protocol.AuthResult {
  return {
    account, generation, username, device, display_name: username,
    access_token: 'a'.repeat(64), refresh_token: 'b'.repeat(64),
    access_expires_at: 100, refresh_expires_at: 200,
  }
}

beforeEach(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('navigator', { userAgent: 'test' })
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
})

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('browser device enrollment', () => {
  it('enrolls distinct devices for two accounts and reuses them after logout', async () => {
    vi.spyOn(protocol, 'register').mockImplementation(async (input) => auth(input.username, input.device_id))
    vi.spyOn(protocol, 'login').mockImplementation(async (input) => auth(input.username, input.device_id))
    const first = await connectAccount('Alice', 'password', 'Alice', signal)
    saveAuth(first)
    clearSavedAuth(first)
    const second = await connectAccount('Bob', 'password', undefined, signal)
    expect(first.device).not.toBe(second.device)
    expect((await connectAccount('ALICE', 'password', undefined, signal)).device).toBe(first.device)
    expect((await connectAccount('bob', 'password', undefined, signal)).device).toBe(second.device)
  })

  it('preserves a signed-out legacy identity even when another user signs in first', async () => {
    const legacy = crypto.randomUUID()
    localStorage.setItem('lim.device.v1', legacy)
    const login = vi.spyOn(protocol, 'login').mockImplementation(async (input) => {
      if (input.device_id === legacy && input.username !== 'legacy_owner') throw new protocol.LimError('unauthenticated')
      return auth(input.username, input.device_id)
    })
    const other = await connectAccount('other', 'password', undefined, signal)
    expect(other.device).not.toBe(legacy)
    expect(localStorage.getItem('lim.device.v1')).toBe(legacy)
    const owner = await connectAccount('legacy_owner', 'password', undefined, signal)
    expect(owner.device).toBe(legacy)
    expect(localStorage.getItem('lim.device.v1')).toBeNull()
    expect(login).toHaveBeenCalledTimes(3)
  })

  it('preserves device revocation when migrating an unclaimed legacy ID', async () => {
    localStorage.setItem('lim.device.v1', crypto.randomUUID())
    const login = vi.spyOn(protocol, 'login').mockRejectedValue(new protocol.LimError('device_revoked'))
    await expect(connectAccount('revoked', 'password', undefined, signal)).rejects.toMatchObject({ kind: 'device_revoked' })
    expect(login).toHaveBeenCalledTimes(1)
  })

  it('leaves the new login intact if another tab switches accounts during a refresh', async () => {
    const old = auth('before', crypto.randomUUID())
    const other = { ...auth('after', crypto.randomUUID()), account: crypto.randomUUID(), refresh_token: 'c'.repeat(64) }
    saveAuth(old)
    vi.spyOn(protocol, 'refresh').mockImplementation(async () => {
      saveAuth(other)
      return { ...old, refresh_token: 'd'.repeat(64) }
    })
    await expect(rotateAuth(old, signal)).rejects.toMatchObject({ kind: 'unauthenticated' })
    clearSavedAuth(old)
    expect(loadSavedAuth()).toEqual(other)
  })
})

describe('email and GitHub login', () => {
  it('resolves the password-proven canonical username before reusing its MLS device', async () => {
    const known = auth('email_owner', crypto.randomUUID())
    saveAuth(known); clearSavedAuth(known)
    vi.spyOn(protocol, 'provePassword').mockResolvedValue({ ticket: 'c'.repeat(64), username: known.username, handle: '' })
    const finish = vi.spyOn(protocol, 'loginTicket').mockResolvedValue(known)
    await expect(connectAccount('Owner@Example.test', 'password', undefined, signal)).resolves.toEqual(known)
    expect(finish).toHaveBeenCalledWith('c'.repeat(64), known.device, expect.any(String), undefined, signal)
  })

  it('accepts only a matching, unexpired, single-use OAuth callback in the initiating tab', async () => {
    const { takeGithubReturn } = await import('./github')
    const storage = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      removeItem: (key: string) => storage.delete(key),
    })
    const attempt = { state: 'tab-state', verifier: 'v'.repeat(43), expires: Date.now() + 60_000 }
    const save = (value = attempt) => storage.set('lim.github.authorization', JSON.stringify(value))
    const query = new URLSearchParams({ state: attempt.state, code: 'one-use' })
    save()
    expect(takeGithubReturn(query)).toEqual({ attempt, code: 'one-use' })
    expect(() => takeGithubReturn(query)).toThrow(expect.objectContaining({ kind: 'github_state_invalid' }))
    save()
    expect(() => takeGithubReturn(new URLSearchParams({ state: 'different', code: 'unused' }))).toThrow(expect.objectContaining({ kind: 'github_state_invalid' }))
    save({ ...attempt, expires: Date.now() - 1 })
    expect(() => takeGithubReturn(query)).toThrow(expect.objectContaining({ kind: 'github_state_invalid' }))
    save()
    expect(() => takeGithubReturn(new URLSearchParams({ state: attempt.state, error: 'access_denied' }))).toThrow(expect.objectContaining({ kind: 'github_cancelled' }))
  })
})
