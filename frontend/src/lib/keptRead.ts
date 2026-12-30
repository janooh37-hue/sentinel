import { useState } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'

import { lostAccess } from '@/pages/employees/useScopedRead'

export interface KeptRead<T> {
  data: T | undefined
  /** Nothing to show: the first read failed, or access was refused. */
  failed: boolean
  /** `data` is the last loaded copy, because the refresh failed. */
  refreshFailed: boolean
}

/** Keeps the last loaded data through a failed refresh, so an editor built on it stays
 *  open with its unsaved work. Once access is refused, only a new answer shows it again. */
export function useKeptRead<T>(
  query: Pick<UseQueryResult<T>, 'data' | 'error' | 'isError' | 'dataUpdatedAt'>,
): KeptRead<T> {
  const [refusedAt, setRefusedAt] = useState<number | null>(null)
  const refused = lostAccess(query.error)
  if (refused && refusedAt !== query.dataUpdatedAt) setRefusedAt(query.dataUpdatedAt)
  const withheld = refused || (query.isError && refusedAt === query.dataUpdatedAt)
  const data = withheld ? undefined : query.data
  return { data, failed: query.isError && data === undefined, refreshFailed: query.isError && data !== undefined }
}
