import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import { isRefusal } from '@/lib/queryFailure'
import { approversQuery, managersQuery } from '@/lib/signerQueries'

/** The people a paper can be sent to or named for, as the server lists them now. */
export interface SignerList<T> {
  options: T[]
  loading: boolean
  /** The server listed them since this screen opened; a cached list may be out of date. */
  current: boolean
  /** They never arrived, or were refused, so there is nobody to choose. */
  failed: boolean
  retrying: boolean
  retry: () => void
}

/**
 * One choice of signer. It starts at `stored`, the signer the paper already has, and
 * follows it until somebody chooses:
 *
 *   untouched  shows `stored`, also when that changes underneath
 *   chosen     by a person; stays whatever happens to `stored`
 *   cleared    by a person; `stored` does not come back
 *   dropped    the server no longer offers the signer; a new `stored` is taken up again
 *
 * Only a list that arrived since the screen opened can drop anyone: a cached list, a
 * failure or a refusal says nothing about who signs. Another `owner` (record, opening)
 * starts over.
 */
export interface SignerChoice<T> extends SignerList<T> {
  value: number | null
  choose: (id: number | null) => void
  touched: boolean
  dropped: boolean
  /** The paper had a signer and now has none, so somebody has to choose one. */
  missing: boolean
  /** A person chose otherwise than what is stored. */
  changed: boolean
}

type Source = typeof managersQuery | typeof approversQuery
type Listed<S extends Source> = Awaited<ReturnType<Extract<S['queryFn'], (...args: never[]) => unknown>>>[number]

function useSignerList<S extends Source>(source: S, enabled: boolean): SignerList<Listed<S>> {
  const query = useQuery({ ...(source as typeof managersQuery), enabled, staleTime: 0, refetchOnMount: 'always' })
  // Also between a refusal and its retry: what was read before may no longer be shown.
  const refused = isRefusal(query.failureReason)
  return {
    options: refused ? [] : (query.data ?? []) as Listed<S>[],
    loading: query.isPending && !query.isError && !refused,
    current: enabled && query.isSuccess && query.isFetchedAfterMount && !query.isFetching,
    failed: refused || (query.isError && query.data === undefined),
    retrying: query.isFetching,
    retry: () => void query.refetch(),
  }
}

/** Accounts that may approve. */
export const useApproverList = (enabled = true) => useSignerList(approversQuery, enabled)

const isGone = <T extends { id: number }>(list: SignerList<T>, options: T[], value: number | null): boolean =>
  list.current && value !== null && !options.some((option) => option.id === value)

interface Held {
  owner: string
  stored: number | null
  /** `undefined` until it is touched. */
  picked: number | null | undefined
  dropped: boolean
}

export function useSigner<T extends { id: number }>(
  list: SignerList<T>,
  { stored, owner, offers }: { stored: number | null; owner: string; offers?: (option: T) => boolean },
): SignerChoice<T> {
  const options = offers ? list.options.filter(offers) : list.options
  const [kept, setHeld] = useState<Held>({ owner, stored, picked: undefined, dropped: false })
  let held = kept
  if (held.owner !== owner || (held.stored !== stored && (held.picked === undefined || held.dropped))) {
    held = { owner, stored, picked: undefined, dropped: false }
  }
  if (isGone(list, options, held.picked === undefined ? stored : held.picked)) held = { owner, stored, picked: null, dropped: true }
  if (held !== kept) setHeld(held)
  const value = held.picked === undefined ? stored : held.picked
  return {
    ...list,
    options,
    value,
    choose: (picked) => setHeld({ owner, stored, picked, dropped: false }),
    touched: held.picked !== undefined,
    dropped: held.dropped,
    missing: value === null && stored !== null,
    changed: held.picked !== undefined && !held.dropped && held.picked !== stored,
  }
}

const offersManager = (branchOnly: boolean) => (manager: Listed<typeof managersQuery>): boolean =>
  manager.active && (!branchOnly || manager.is_branch_manager)

/** The signing manager named on a paper, and whether an approval can reach them. */
export function useSigningManager({ stored, owner, enabled = true }: { stored: number | null; owner: string; enabled?: boolean }) {
  const signer = useSigner(useSignerList(managersQuery, enabled), { stored, owner, offers: offersManager(false) })
  return {
    ...signer,
    /** The approval chain reaches the manager through the linked login account. */
    canRoute: Boolean(signer.options.find((manager) => manager.id === signer.value)?.user_id),
  }
}
export type SigningManager = ReturnType<typeof useSigningManager>

/** The managers a form field offers. The form holds the value; `onDrop` empties it. */
export function useOfferedManagers({ value, branchOnly, onDrop }: { value: number | null; branchOnly: boolean; onDrop: () => void }) {
  const list = useSignerList(managersQuery, true)
  const options = list.options.filter(offersManager(branchOnly))
  const gone = isGone(list, options, value)
  const drop = useRef(onDrop)
  useEffect(() => {
    drop.current = onDrop
  })
  useEffect(() => {
    if (gone) drop.current()
  }, [gone, value])
  return { ...list, options }
}
