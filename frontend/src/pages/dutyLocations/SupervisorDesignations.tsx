/**
 * SupervisorDesignations — per-unit editor for the duty-supervisor notification
 * designations.  Lists the posts designated to receive WhatsApp/SMS alerts for
 * a given duty unit, with Add (combobox-backed) and Remove controls.
 *
 * Props:
 *  - unit, site: the active duty unit key (Arabic name) at one site.  Must not be UNASSIGNED.
 *  - posts: candidate post strings for the <datalist> (from postsForUnit).
 *
 * Reads from / writes to the /duty-supervisors/ API (Task 3, Phase 2a).
 * Bilingual (AR/EN) via useTranslation(); logical CSS; dir="auto" on Arabic text.
 */

import { useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Result from 'effect/Result'
import * as Schedule from 'effect/Schedule'

import { Button } from '@/components/ui/button'
import { api, ApiError, type DutySupervisorRead } from '@/lib/api'
import { AUTH_KEY } from '@/lib/authContext'
import type { EmployeeSite } from '@/lib/employeeSite'

interface Props {
  /** Active duty unit (Arabic name). */
  unit: string
  site: EmployeeSite
  /** Candidate post strings for the add-row datalist. */
  posts: string[]
}

const DATALIST_ID = 'supervisor-posts-datalist'
const DESIGNATIONS_KEY = ['duty-supervisors'] as const

function isDenied(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 401 || error.status === 403)
}

// Only the idempotent read retries. Cancellation interrupts both fetch and backoff.
const loadDesignations = Effect.tryPromise({
  try: (signal) => api.listDutySupervisors(signal),
  catch: (error) => error,
}).pipe(
  Effect.timeout('8 seconds'),
  Effect.retry({
    times: 1,
    schedule: Schedule.spaced('300 millis'),
    while: (error) => error instanceof TypeError || Cause.isTimeoutError(error)
      || (error instanceof ApiError && [408, 502, 503, 504].includes(error.status)),
  }),
  Effect.result,
)

export function SupervisorDesignations({ unit, site, posts }: Props): React.JSX.Element | null {
  const { t } = useTranslation()
  const qc = useQueryClient()

  // Text belongs to the unit it was typed for: it waits there while another is open.
  const place = `${site}:${unit}`
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({})
  const [failedPlace, setFailedPlace] = useState<string | null>(null)
  const designation = drafts[place] ?? ''

  // Denial belongs to this mount, not to a future editor with restored access.
  const [deniedStatus, setDeniedStatus] = useState<number | null>(null)
  const list = useQuery<DutySupervisorRead[]>({
    queryKey: DESIGNATIONS_KEY,
    enabled: deniedStatus === null,
    queryFn: async ({ signal }) => {
      const result = await Effect.runPromise(loadDesignations, { signal })
      return Result.getOrThrowWith(result, (error) => error)
    },
    retry: false,
  })

  const invalidate = () => void qc.invalidateQueries({ queryKey: DESIGNATIONS_KEY })

  const addMut = useMutation({
    mutationFn: (added: { place: string; site: EmployeeSite; unit: string; post: string }) =>
      api.addDutySupervisor({ site: added.site, duty_unit: added.unit, recipient_duty_post: added.post }),
    onSuccess: (_row, added) => {
      setDrafts((all) => ({ ...all, [added.place]: '' }))
      setFailedPlace(null)
      invalidate()
    },
    onError: (error, added) => {
      if (isDenied(error)) return
      setFailedPlace(added.place)
      toast.error(t('dutySupervisors.addError'))
    },
  })

  const removeMut = useMutation({
    mutationFn: (id: number) => api.deleteDutySupervisor(id),
    onSuccess: invalidate,
    onError: (error) => {
      if (!isDenied(error)) toast.error(t('dutySupervisors.removeError'))
    },
  })

  const denial = [list.error, addMut.error, removeMut.error].find(isDenied)
  if (denial && deniedStatus === null) setDeniedStatus(denial.status)

  useEffect(() => {
    if (deniedStatus === null) return
    // The observer is disabled before eviction, so it cannot refetch on denial.
    qc.removeQueries({ queryKey: DESIGNATIONS_KEY, exact: true })
    void qc.invalidateQueries({ queryKey: ['my-capabilities'] })
    if (deniedStatus === 401) void qc.invalidateQueries({ queryKey: AUTH_KEY })
  }, [deniedStatus, qc])

  if (denial || deniedStatus !== null) return null
  const unitDesignations = list.data?.filter((d) => d.site === site && d.duty_unit === unit)

  function handleAdd(): void {
    const trimmed = designation.trim()
    if (!trimmed) return
    addMut.mutate({ place, site, unit, post: trimmed })
  }

  return (
    <div className="border-t border-hairline px-4 py-4 sm:px-5">
      {/* Section header */}
      <div className="mb-3">
        <p className="text-[0.9em] font-semibold text-foreground">
          {t('dutySupervisors.title')}
        </p>
        <p className="text-[0.78em] text-muted-foreground">
          {t('dutySupervisors.subtitle')}
        </p>
      </div>

      {/* Designation list */}
      {list.isError && (
        <div role="alert" className="mb-3 flex flex-wrap items-center gap-3 text-sm">
          <p>{t('dutySupervisors.loadError')}</p>
          <Button size="sm" variant="secondary" disabled={list.isFetching} onClick={() => void list.refetch()}>
            {t('common.retry')}
          </Button>
        </div>
      )}
      {list.isPending && <p role="status" className="text-sm">{t('common.loading')}</p>}
      {unitDesignations && !list.isError && unitDesignations.length === 0 ? (
        <p className="mb-3 text-[0.82em] text-muted-foreground">
          {t('dutySupervisors.empty')}
        </p>
      ) : unitDesignations?.length ? (
        <ul className="mb-3 space-y-1.5">
          {unitDesignations.map((d) => (
            <li
              key={d.id}
              className="flex items-center gap-2 rounded-lg border border-border bg-surface/60 px-3 py-1.5"
            >
              <span
                className="flex-1 text-[0.85em] text-foreground"
                dir="auto"
              >
                {d.recipient_duty_post}
              </span>
              <button
                type="button"
                onClick={() => removeMut.mutate(d.id)}
                disabled={removeMut.isPending || list.isError}
                className="rounded px-2 py-0.5 text-[0.78em] font-medium text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/30 disabled:opacity-50"
              >
                {t('dutySupervisors.remove')}
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {/* Add row */}
      {list.isSuccess && (
        <>
          <datalist id={DATALIST_ID}>
            {posts.map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
          <div className="flex gap-2">
            <input
              type="text"
              list={DATALIST_ID}
              value={designation}
              onChange={(e) => setDrafts((all) => ({ ...all, [place]: e.target.value }))}
              placeholder={t('dutySupervisors.designation')}
              aria-label={t('dutySupervisors.designation')}
              dir="auto"
              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-surface px-3 text-[0.85em] text-foreground placeholder:text-faint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
            />
            <button
              type="button"
              onClick={handleAdd}
              disabled={addMut.isPending || !designation.trim()}
              className="h-8 rounded-md bg-primary px-3 text-[0.82em] font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:opacity-50"
            >
              {t('dutySupervisors.add')}
            </button>
          </div>
          {failedPlace === place && (
            <p className="mt-1.5 text-[0.78em] text-destructive" dir="auto">
              {t('dutySupervisors.addError')}
            </p>
          )}
        </>
      )}
    </div>
  )
}
