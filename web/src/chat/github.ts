import { LimError, toBase64 } from './protocol'
import type { Providers } from './protocol'

const storageKey = 'lim.github.authorization'
export const githubCallback = '/auth/github/callback'
type Attempt = { state: string; verifier: string; expires: number; account?: string; device?: string }

const base64url = (bytes: Uint8Array) => toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)))

export async function startGithub(provider: NonNullable<Providers['github']>, owner?: { account: string; device: string }) {
  if (new URL(provider.redirect_uri).origin !== location.origin) throw new LimError('github_origin')
  const attempt: Attempt = { state: random(), verifier: random(), expires: Date.now() + 600_000,
    account: owner?.account, device: owner?.device }
  const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(attempt.verifier))
  const url = new URL(provider.authorize_url)
  url.search = new URLSearchParams({ client_id: provider.client_id, redirect_uri: provider.redirect_uri,
    state: attempt.state, code_challenge: base64url(new Uint8Array(challenge)), code_challenge_method: 'S256' }).toString()
  sessionStorage.setItem(storageKey, JSON.stringify(attempt))
  location.assign(url)
}

export function takeGithubReturn(query: URLSearchParams): { attempt: Attempt; code: string } {
  let attempt: Attempt | null = null
  try {
    const saved = sessionStorage.getItem(storageKey)
    sessionStorage.removeItem(storageKey)
    if (saved) attempt = JSON.parse(saved)
  } catch { throw new LimError('github_state_invalid') }
  if (!attempt?.state || !attempt.verifier || !Number.isFinite(attempt.expires) || attempt.expires <= Date.now()
    || query.get('state') !== attempt.state) throw new LimError('github_state_invalid')
  const code = query.get('code')
  if (query.has('error') || !code) throw new LimError('github_cancelled')
  return { attempt, code }
}
