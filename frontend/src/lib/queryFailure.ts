import { ApiError } from '@/lib/api'

/** Access ended (401/403), as opposed to a server that is busy or out of reach. */
export function isRefusal(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403)
}

export interface QueryResult {
  isError: boolean
  data: unknown
  error: unknown
}

/**
 * Whether a query has a result it may show. A refresh that fails keeps the last
 * one on screen, marked as such; a refusal does not.
 */
export function hasResult({ isError, data, error }: QueryResult): boolean {
  return data !== undefined && !(isError && isRefusal(error))
}
