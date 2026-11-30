import { useCallback, useEffect, useRef, useState } from 'react'
import { explain, sessionEnded } from './protocol'
import type { Account, AccountPrefs, ContactEntry, ContactPatch, ContactRequest, LimClient } from './protocol'

const initial = {
  contacts: [] as ContactEntry[],
  incomingRequests: [] as ContactRequest[],
  outgoingRequests: [] as ContactRequest[],
  blockedAccounts: [] as Account[],
  accountPrefs: undefined as AccountPrefs | null | undefined,
  requestsAvailable: undefined as boolean | undefined,
  blocksAvailable: undefined as boolean | undefined,
  contactsError: '',
  contactsReady: false,
}

export function useAccountSearch(client: LimClient, generation: string, query: string) {
  const [attempt, setAttempt] = useState(0)
  const [found, setFound] = useState<{ query: string; attempt: number; users: Account[]; issue?: string } | null>(null)
  const normalized = query.trim().replace(/^@/, '')
  useEffect(() => {
    if (!normalized) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void client.searchAccounts(generation, normalized, controller.signal)
        .then(({ users }) => {
          if (!controller.signal.aborted) setFound({ query: normalized, attempt, users })
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) setFound({ query: normalized, attempt, users: [], issue: explain(error) })
        })
    }, 220)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [client, generation, normalized, attempt])

  const result = found?.query === normalized && found.attempt === attempt ? found : null
  return { normalized, result, retrySearch: () => setAttempt((value) => value + 1) }
}

function upsert<T>(list: T[], entry: T, matches: (item: T) => boolean) {
  return list.some(matches) ? list.map((item) => matches(item) ? entry : item) : [...list, entry]
}

export function useContacts(client: LimClient, generation: string, disconnect: (issue?: string) => void) {
  const [state, setState] = useState(initial)
  const session = useRef<{ signal: AbortSignal; refresh: () => Promise<void>; version: number } | null>(null)

  useEffect(() => {
    // The controller also cancels in-flight edits when the signed-in workspace is replaced.
    const lifetime = new AbortController()
    let pending: Promise<void> | undefined
    let again = false
    const current = { signal: lifetime.signal, refresh, version: 0 }
    session.current = current

    function refresh() {
      if (current.signal.aborted) return Promise.resolve()
      if (pending) {
        again = true
        return pending
      }
      const version = current.version
      const requestSignal = current.signal
      pending = Promise.allSettled([
        client.listContacts(generation, requestSignal),
        client.listContactRequests(generation, requestSignal),
        client.listBlocks(generation, requestSignal),
        client.getAccountPrefs(generation, requestSignal),
      ] as const).then(([contacts, requests, blocks, prefs]) => {
        if (requestSignal.aborted || version !== current.version) return
        const failures = [contacts, requests, blocks, prefs].flatMap((result) =>
          result.status === 'rejected' ? [result.reason as unknown] : [])
        const terminal = failures.find(sessionEnded)
        if (terminal) {
          disconnect(explain(terminal))
          return
        }
        setState((previous) => ({
          contacts: contacts.status === 'fulfilled' ? contacts.value.contacts : previous.contacts,
          incomingRequests: requests.status === 'fulfilled' ? requests.value?.incoming ?? [] : previous.incomingRequests,
          outgoingRequests: requests.status === 'fulfilled' ? requests.value?.outgoing ?? [] : previous.outgoingRequests,
          blockedAccounts: blocks.status === 'fulfilled' ? blocks.value?.blocks ?? [] : previous.blockedAccounts,
          accountPrefs: prefs.status === 'fulfilled' ? prefs.value : previous.accountPrefs,
          requestsAvailable: requests.status === 'fulfilled' ? requests.value !== null : previous.requestsAvailable,
          blocksAvailable: blocks.status === 'fulfilled' ? blocks.value !== null : previous.blocksAvailable,
          contactsError: failures.length ? explain(failures[0]) : '',
          contactsReady: true,
        }))
      }).finally(() => {
        pending = undefined
        if (again && !requestSignal.aborted) {
          again = false
          return refresh()
        }
      })
      return pending
    }

    return () => {
      lifetime.abort()
      if (session.current === current) session.current = null
    }
  }, [client, generation, disconnect])

  const refreshContacts = useCallback(() => session.current?.refresh() ?? Promise.resolve(), [])

  const mutate = useCallback(async <T,>(
    operation: (signal: AbortSignal) => Promise<T>,
    apply: (previous: typeof initial, result: T) => typeof initial,
  ) => {
    const current = session.current
    if (!current) return
    try {
      const result = await operation(current.signal)
      if (current.signal.aborted) return
      current.version += 1
      setState((previous) => apply(previous, result))
      void current.refresh()
    } catch (error) {
      if (!current.signal.aborted && sessionEnded(error)) disconnect(explain(error))
      throw error
    }
  }, [disconnect])

  return {
    ...state,
    refreshContacts,
    updateContact: (accountId: string, patch: ContactPatch) => mutate(
      (signal) => client.updateContact(generation, accountId, patch, signal),
      (previous, { contact }) => ({ ...previous, contacts: upsert(previous.contacts, contact, (item) => item.account === contact.account) }),
    ),
    sendContactRequest: (accountId: string, note?: string) => mutate(
      (signal) => client.sendContactRequest(generation, accountId, note, signal),
      (previous, { request, contact }) => ({
        ...previous,
        ...(request.to_account === accountId
          ? { outgoingRequests: upsert(previous.outgoingRequests, request, (item) => item.request_id === request.request_id) }
          : { incomingRequests: upsert(previous.incomingRequests, request, (item) => item.request_id === request.request_id) }),
        contacts: contact ? upsert(previous.contacts, contact, (item) => item.account === contact.account) : previous.contacts,
      }),
    ),
    respondContactRequest: (requestId: string, action: 'accept' | 'reject') => mutate(
      (signal) => client.respondContactRequest(generation, requestId, action, signal),
      (previous, { request, contact }) => ({
        ...previous,
        incomingRequests: upsert(previous.incomingRequests, request, (item) => item.request_id === request.request_id),
        contacts: contact ? upsert(previous.contacts, contact, (item) => item.account === contact.account) : previous.contacts,
      }),
    ),
    removeContact: (accountId: string) => mutate(
      (signal) => client.removeContact(generation, accountId, signal),
      (previous) => ({ ...previous, contacts: previous.contacts.filter((item) => item.account !== accountId) }),
    ),
    blockContact: (account: Account) => mutate(
      (signal) => client.blockContact(generation, account.account, signal),
      (previous) => ({
        ...previous,
        blockedAccounts: upsert(previous.blockedAccounts, account, (item) => item.account === account.account),
        incomingRequests: previous.incomingRequests.map((item) =>
          item.from_account === account.account && item.status === 'pending' ? { ...item, status: 'canceled' } : item),
        outgoingRequests: previous.outgoingRequests.map((item) =>
          item.to_account === account.account && item.status === 'pending' ? { ...item, status: 'canceled' } : item),
      }),
    ),
    unblockContact: (accountId: string) => mutate(
      (signal) => client.unblockContact(generation, accountId, signal),
      (previous) => ({ ...previous, blockedAccounts: previous.blockedAccounts.filter((item) => item.account !== accountId) }),
    ),
    setAccountPrefs: (patch: Partial<AccountPrefs>) => mutate(
      (signal) => client.setAccountPrefs(generation, patch, signal),
      (previous, accountPrefs) => ({ ...previous, accountPrefs }),
    ),
  }
}
