import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'

/** The people a paper can be sent to or named for, as the server lists them now. */
export interface SignerList<T> {
  options: T[]
  loading: boolean
  /** The server listed them since this screen opened; a cached list may be out of date. */
  current: boolean
  /** They never arrived, so there is nobody to choose until `retry` works. */
  failed: boolean
  retrying: boolean
  retry: () => void
}

export interface SignerChoice<T> extends SignerList<T> {
  value: number | null
  choose: (id: number | null) => void
  /** The manager filled in here can no longer sign this paper, so the choice was emptied. */
  dropped: boolean
}

// The keys are shared with Settings, whose changes refresh them.
const MANAGERS = { queryKey: ['managers'], queryFn: () => api.listManagers() }
const APPROVERS = { queryKey: ['books', 'approvers'], queryFn: () => api.listApprovers() }

function useSignerList<T>(source: { queryKey: string[]; queryFn: () => Promise<T[]> }, enabled: boolean): SignerList<T> {
  const query = useQuery({ ...source, enabled, staleTime: 0, refetchOnMount: 'always' })
  return {
    options: query.data ?? [],
    loading: query.isPending && !query.isError,
    current: enabled && query.isSuccess && query.isFetchedAfterMount && !query.isFetching,
    failed: query.isError && query.data === undefined,
    retrying: query.isFetching,
    retry: () => void query.refetch(),
  }
}

/** Accounts that may approve. */
export const useApproverList = (enabled = true) => useSignerList(APPROVERS, enabled)

/**
 * One choice of signer, held by its owner. A choice the server no longer offers is really
 * emptied, not only hidden, but never on the word of a cached list or a failed request.
 * An owner that starts from an earlier signer keeps `undefined` for "not touched": `null`
 * always means that somebody has to choose again.
 */
export function useSignerChoice<T extends { id: number }>(
  list: SignerList<T>,
  { value, onChange, offers }: {
    value: number | null
    onChange: (id: number | null) => void
    offers?: (option: T) => boolean
  },
): SignerChoice<T> {
  const options = offers ? list.options.filter(offers) : list.options
  const gone = list.current && value !== null && !options.some((option) => option.id === value)
  const [emptied, setEmptied] = useState(false)
  if (gone && !emptied) setEmptied(true)
  const latest = useRef(onChange)
  useEffect(() => {
    latest.current = onChange
  })
  useEffect(() => {
    if (gone) latest.current(null)
  }, [gone])
  return {
    ...list,
    options,
    value,
    choose: (id) => {
      setEmptied(false)
      onChange(id)
    },
    dropped: emptied && value === null,
  }
}

interface SigningManagerOptions {
  value: number | null
  onChange: (id: number | null) => void
  /** The paper is signed by a branch manager. */
  branchOnly?: boolean
  enabled?: boolean
}

/** The signing manager named on a paper, and whether an approval can reach them. */
export function useSigningManager({ value, onChange, branchOnly = false, enabled = true }: SigningManagerOptions) {
  const signer = useSignerChoice(useSignerList(MANAGERS, enabled), {
    value,
    onChange,
    offers: (manager) => manager.active && (!branchOnly || manager.is_branch_manager),
  })
  return {
    ...signer,
    /** The approval chain reaches the manager through the linked login account. */
    canRoute: Boolean(signer.options.find((manager) => manager.id === value)?.user_id),
  }
}
export type SigningManager = ReturnType<typeof useSigningManager>
