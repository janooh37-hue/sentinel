import { ApiError } from '@/lib/api'

/** Access ended (401/403), as opposed to a server that is busy or out of reach. */
export function isRefusal(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403)
}

/**
 * Whether a failed query has nothing it may show. A refresh that fails keeps
 * the last result on screen; a refusal does not.
 */
export function failedWithoutData(query: { isError: boolean; data: unknown; error: unknown }): boolean {
  return query.isError && (query.data === undefined || isRefusal(query.error))
}
