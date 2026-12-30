import { useState, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor, type RenderHookResult } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useSigningManager, type SigningManager } from './useSigner'

const KHALID = { id: 4, name_en: 'Khalid', active: true, user_id: 40, is_branch_manager: false }
const ALI = { id: 5, name_en: 'Ali', active: true, user_id: null, is_branch_manager: true }
const SALEM = { id: 6, name_en: 'Salem', active: true, user_id: 60, is_branch_manager: true }
const list = vi.spyOn(api, 'listManagers')

function answer(): { resolve: (managers: object[]) => void; reject: () => void } {
  let done!: (managers: never) => void
  let fail!: (reason: Error) => void
  list.mockReturnValueOnce(new Promise((resolve, reject) => {
    done = resolve
    fail = reject
  }))
  return { resolve: (managers) => done(managers as never), reject: () => fail(new Error('offline')) }
}

type Held = SigningManager & { held: number | null | undefined }
/** An owner that starts from an earlier signer, as the forms do. */
function hold(start: number | null, { cached, branchOnly }: { cached?: object[]; branchOnly?: boolean } = {}): RenderHookResult<Held, unknown> & { client: QueryClient } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
  if (cached) client.setQueryData(['managers'], cached)
  const hook = renderHook(() => {
    const [held, setHeld] = useState<number | null | undefined>(undefined)
    return { held, ...useSigningManager({ value: held === undefined ? start : held, onChange: setHeld, branchOnly }) }
  }, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
  return { ...hook, client }
}

describe('useSigningManager', () => {
  afterEach(() => list.mockReset())

  it('asks the server again and does not empty a choice on the word of a cached list', async () => {
    const server = answer()
    const { result } = hold(5, { cached: [KHALID] })
    expect(list).toHaveBeenCalledTimes(1)
    expect([result.current.value, result.current.held]).toEqual([5, undefined])

    act(() => server.resolve([KHALID, ALI]))

    await waitFor(() => expect(result.current.current).toBe(true))
    expect([result.current.value, result.current.held, result.current.dropped]).toEqual([5, undefined, false])
  })

  it.each([
    ['deactivated', [KHALID, SALEM], false],
    ['not a branch manager', [{ ...ALI, is_branch_manager: false }, SALEM], true],
  ])('really empties a choice that is %s, and says so until another is made', async (_, managers, branchOnly) => {
    list.mockResolvedValue(managers as never)
    const { result } = hold(5, { branchOnly })
    await waitFor(() => expect(result.current.held).toBeNull())
    expect([result.current.value, result.current.dropped]).toEqual([null, true])

    act(() => result.current.choose(6))
    expect([result.current.held, result.current.dropped]).toEqual([6, false])
  })

  it('keeps the choice through a failure, and settles it once a retry answers', async () => {
    list.mockRejectedValueOnce(new Error('offline'))
    const { result } = hold(5)
    await waitFor(() => expect(result.current.failed).toBe(true))
    expect([result.current.value, result.current.dropped]).toEqual([5, false])

    list.mockResolvedValue([KHALID] as never)
    act(() => result.current.retry())
    await waitFor(() => expect(result.current.dropped).toBe(true))
    expect(result.current.failed).toBe(false)
  })

  it('keeps the choice when only the refresh of a cached list fails', async () => {
    const server = answer()
    const { result } = hold(5, { cached: [KHALID] })
    act(() => server.reject())
    await waitFor(() => expect(result.current.retrying).toBe(false))
    expect([result.current.value, result.current.failed, result.current.options.length]).toEqual([5, false, 1])
  })

  it('tells an emptied choice from an untouched one without calling it dropped', async () => {
    list.mockResolvedValue([KHALID, ALI] as never)
    const { result } = hold(5)
    await waitFor(() => expect(result.current.current).toBe(true))
    expect(result.current.held).toBeUndefined()
    act(() => result.current.choose(null))
    expect([result.current.held, result.current.dropped]).toEqual([null, false])
  })

  it('follows a change made to the managers in Settings', async () => {
    list.mockResolvedValue([ALI] as never)
    const { result, client } = hold(5)
    await waitFor(() => expect(result.current.current).toBe(true))
    expect(result.current.canRoute).toBe(false)

    list.mockResolvedValue([{ ...ALI, user_id: 50 }] as never)
    await act(() => client.invalidateQueries({ queryKey: ['managers'] }))
    await waitFor(() => expect(result.current.canRoute).toBe(true))
  })
})
