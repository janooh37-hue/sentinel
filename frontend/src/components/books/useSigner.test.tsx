/** The signer's states against everything that can happen underneath them. */
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError } from '@/lib/api'
import { AUTH_KEY } from '@/lib/authContext'
import { createQueryCache } from '@/lib/deviceCache'
import { useApproverList, useSigner, useSigningManager, type SigningManager } from './useSigner'

const KHALID = { id: 4, name_en: 'Khalid', active: true, user_id: 40, is_branch_manager: false }
const ALI = { id: 5, name_en: 'Ali', active: true, user_id: null, is_branch_manager: true }
const SALEM = { id: 6, name_en: 'Salem', active: true, user_id: 60, is_branch_manager: true }
const ALL = [KHALID, ALI, SALEM]
const REFUSED = new ApiError(403, 'FORBIDDEN', 'No')
const BUSY = new ApiError(503, 'UNAVAILABLE', 'Later')
const list = vi.spyOn(api, 'listManagers')
const answer = (...managers: object[]): void => void list.mockResolvedValue(managers as never)

function start(props: { stored: number | null; owner?: string }, { cached, retry = false }: { cached?: object[]; retry?: number | false } = {}) {
  const client = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry, staleTime: 60_000 } } })
  client.setQueryData(AUTH_KEY, { id: 7 })
  if (cached) client.setQueryData(['managers'], cached)
  const { result, rerender } = renderHook(
    ({ stored, owner = 'permit 1' }: { stored: number | null; owner?: string }) => useSigningManager({ stored, owner }),
    { initialProps: props, wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> },
  )
  const refetch = (): Promise<void> => act(async () => {
    await client.invalidateQueries({ queryKey: ['managers'] })
    // The cache tells its readers in a later task.
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return { result, rerender, client, refetch, settled: () => waitFor(() => expect(result.current.current).toBe(true)) }
}

type State = 'untouched' | 'chosen' | 'cleared' | 'dropped'
const seen = ({ value, touched, dropped, missing, changed }: SigningManager) => ({ value, touched, dropped, missing, changed })
const UNTOUCHED = { touched: false, dropped: false, missing: false, changed: false }
const IS: Record<State, object> = {
  untouched: { value: 4, ...UNTOUCHED },
  chosen: { value: 5, touched: true, dropped: false, missing: false, changed: true },
  cleared: { value: null, touched: true, dropped: false, missing: true, changed: true },
  dropped: { value: null, touched: true, dropped: true, missing: true, changed: false },
}
const STATES = Object.keys(IS) as State[]

/** A signer stored as 4, brought to `state` with everyone else still on offer. */
async function reach(state: State) {
  answer(...(state === 'dropped' ? [ALI, SALEM] : ALL))
  const signer = start({ stored: 4 })
  await signer.settled()
  if (state === 'chosen') act(() => signer.result.current.choose(5))
  if (state === 'cleared') act(() => signer.result.current.choose(null))
  expect(seen(signer.result.current)).toEqual(IS[state])
  return signer
}

afterEach(() => list.mockReset())

describe('a signer in each state', () => {
  it.each(STATES)('%s: starts over for another opening of the same record', async (state) => {
    const { result, rerender } = await reach(state)
    answer(...ALL)
    rerender({ stored: 6, owner: 'permit 1, again' })
    expect(seen(result.current)).toEqual({ value: 6, ...UNTOUCHED })
  })

  it.each(STATES)('%s: starts over for another record, and for a new one without a signer', async (state) => {
    const { result, rerender } = await reach(state)
    rerender({ stored: 6, owner: 'permit 2' })
    expect(seen(result.current)).toEqual({ value: 6, ...UNTOUCHED })
    rerender({ stored: null, owner: 'new' })
    expect(seen(result.current)).toEqual({ value: null, ...UNTOUCHED })
  })

  it.each<[State, object]>([
    ['untouched', { value: 6, ...UNTOUCHED }],
    ['chosen', IS.chosen],
    ['cleared', IS.cleared],
    ['dropped', { value: 6, ...UNTOUCHED }],
  ])('%s: another signer saved elsewhere for the same record', async (state, expected) => {
    const { result, rerender } = await reach(state)
    rerender({ stored: 6 })
    expect(seen(result.current)).toEqual(expected)
  })

  it.each<[State, object]>([
    ['untouched', IS.untouched],
    ['chosen', IS.chosen],
    ['cleared', IS.cleared],
    ['dropped', IS.dropped],
  ])('%s: a refresh that lists everybody again', async (state, expected) => {
    const { result, refetch } = await reach(state)
    answer(...ALL)
    await refetch()
    expect(seen(result.current)).toEqual(expected)
  })

  it.each<[State, object]>([
    ['untouched', IS.dropped],
    ['chosen', IS.dropped],
    ['cleared', IS.cleared],
    ['dropped', IS.dropped],
  ])('%s: a refresh that no longer lists the signer', async (state, expected) => {
    const { result, refetch } = await reach(state)
    answer(SALEM)
    await refetch()
    expect(seen(result.current)).toEqual(expected)
  })

  it.each(STATES)('%s: a refresh that fails for the moment keeps names and choice', async (state) => {
    const { result, refetch } = await reach(state)
    const names = result.current.options
    list.mockRejectedValue(BUSY)
    await refetch()
    expect(seen(result.current)).toEqual(IS[state])
    expect([result.current.options, result.current.failed]).toEqual([names, false])
  })

  it.each(STATES)('%s: a refusal hides every name, keeps the choice, and reaches nobody', async (state) => {
    const { result, refetch, client } = await reach(state)
    list.mockRejectedValue(REFUSED)
    await refetch()
    expect(seen(result.current)).toEqual(IS[state])
    expect([result.current.options, result.current.failed, result.current.canRoute]).toEqual([[], true, false])
    expect(client.getQueryData(['managers'])).toBeUndefined()

    // A later failure of another kind does not bring them back.
    list.mockRejectedValue(BUSY)
    await act(async () => result.current.retry())
    await waitFor(() => expect(result.current.retrying).toBe(false))
    expect(result.current.options).toEqual([])
  })

  it.each(STATES)('%s: an ended session forgets the account and its names', async (state) => {
    const { result, refetch, client } = await reach(state)
    client.setQueryData(['permit', 1], { company: 'ACME' })
    list.mockRejectedValue(new ApiError(401, 'NOT_AUTHENTICATED', 'No'))
    await refetch()
    expect(client.getQueryData(AUTH_KEY)).toBeNull()
    expect(client.getQueryData(['permit', 1])).toBeUndefined()
    expect(result.current.options).toEqual([])
  })
})

describe('a signer list that is still on its way', () => {
  it('offers nobody and keeps the stored signer while it loads', async () => {
    list.mockReturnValue(new Promise(() => {}))
    const { result } = start({ stored: 4 })
    expect(seen(result.current)).toEqual(IS.untouched)
    expect([result.current.loading, result.current.failed, result.current.options]).toEqual([true, false, []])
  })

  it('asks again although a list is cached, and drops nobody on the word of that one', async () => {
    let arrive!: (managers: never) => void
    list.mockReturnValue(new Promise((resolve) => { arrive = resolve }))
    const { result, settled } = start({ stored: 4 }, { cached: [ALI] })
    expect(list).toHaveBeenCalledTimes(1)
    expect(seen(result.current)).toEqual(IS.untouched)
    act(() => arrive(ALL as never))
    await settled()
    expect(seen(result.current)).toEqual(IS.untouched)
  })

  it('says when it never came, and settles the signer once a retry answers', async () => {
    list.mockRejectedValue(BUSY)
    const { result } = start({ stored: 4 })
    await waitFor(() => expect(result.current.failed).toBe(true))
    expect(seen(result.current)).toEqual(IS.untouched)
    answer(ALI)
    await act(async () => result.current.retry())
    await waitFor(() => expect(seen(result.current)).toEqual(IS.dropped))
    expect(result.current.failed).toBe(false)
  })

  it('hides cached names at the first refusal, before it is asked again', async () => {
    list.mockRejectedValue(REFUSED)
    const { result } = start({ stored: 4 }, { cached: ALL, retry: 1 })
    expect(result.current.options).toHaveLength(3)
    await waitFor(() => expect(result.current.options).toEqual([]))
    expect([list.mock.calls.length, result.current.failed]).toEqual([1, true])
  })

  it('says nothing about an account that signed in meanwhile', async () => {
    let refuse!: (reason: Error) => void
    list.mockReturnValue(new Promise((_, reject) => { refuse = reject }))
    const { client } = start({ stored: 4 })
    client.setQueryData(AUTH_KEY, { id: 8 })
    await act(async () => refuse(new ApiError(401, 'NOT_AUTHENTICATED', 'No')))
    expect(client.getQueryData(AUTH_KEY)).toEqual({ id: 8 })
  })
})

it('follows an account linked in Settings', async () => {
  answer(ALI)
  const { result, refetch, settled } = start({ stored: 5 })
  await settled()
  expect(result.current.canRoute).toBe(false)
  answer({ ...ALI, user_id: 50 })
  await refetch()
  expect(result.current.canRoute).toBe(true)
})

it('treats a signer outside the offered part of the list as dropped', async () => {
  vi.spyOn(api, 'listApprovers').mockResolvedValue([{ id: 4, name: 'Khalid', is_branch_manager: false }, { id: 5, name: 'Ali', is_branch_manager: true }] as never)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const { result } = renderHook(
    () => useSigner(useApproverList(), { stored: 4, owner: 'book', offers: (a) => a.is_branch_manager }),
    { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> },
  )
  await waitFor(() => expect(result.current.dropped).toBe(true))
  expect(result.current.options.map((option) => option.id)).toEqual([5])
})
