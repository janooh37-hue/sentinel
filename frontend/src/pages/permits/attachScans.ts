import type { QueryClient } from '@tanstack/react-query'

import { ApiError, type PermitRead } from '@/lib/api'
import { isGone, lostAccess } from './lostAccess'

/** What an edit or a scan names as the version of the permit it was made on. */
export const lastChange = (permit: PermitRead): string => permit.updated_at ?? permit.created_at

/**
 * Attaches scans one after another, each to the permit as the answer before left it, so a
 * scan never lands on an entry that someone changed meanwhile. A scan that fails is counted.
 * After a refusal that would meet every other scan too, the rest is not sent.
 */
export async function attachScans(
  qc: QueryClient,
  permit: PermitRead,
  uploads: ((seen: string) => Promise<PermitRead>)[],
  still: () => void,
): Promise<{ permit: PermitRead; failed: number; error?: unknown }> {
  let saved = permit
  let failed = 0
  let error: unknown
  for (const [index, upload] of uploads.entries()) {
    still()
    try {
      saved = await upload(lastChange(saved))
    } catch (err) {
      const moved = err instanceof ApiError && err.status === 409
      if (err instanceof ApiError && (moved || isGone(err) || lostAccess(qc, err)))
        return { permit: saved, failed: failed + uploads.length - index, error: err }
      failed += 1
      error = err
    }
  }
  return { permit: saved, failed, error }
}
