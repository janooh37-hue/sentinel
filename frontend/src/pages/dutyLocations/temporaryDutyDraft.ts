import { z } from 'zod'

import type { DutyCoverCreate, DutyCoverEmployee } from '@/lib/dutyCover'
import { parseUtcMs } from '@/lib/time'
import { coverBoundary } from './dutyCoverDates'

export type CoverMode = DutyCoverCreate['items'][number]['mode']

export function wholeDaysAvailable(mode: CoverMode, crewId: string): boolean {
  return mode === 'partial' || Boolean(crewId)
}

const timingSchema = z.object({
  mode: z.enum(['partial', 'replacement']),
  crewId: z.string(),
  wholeDays: z.boolean(),
  startDate: z.string(),
  startTime: z.string(),
  endDate: z.string(),
  endTime: z.string(),
})
export type CoverTiming = z.infer<typeof timingSchema>

export const EMPTY_TIMING: CoverTiming = {
  mode: 'partial', crewId: '', wholeDays: true, startDate: '', startTime: '', endDate: '', endTime: '',
}

/** Shared timing, or a row's own timing. The two are edited by the same fields. */
export type TimingPath = 'shared' | `rows.${number}.timing`

const rowSchema = z.object({
  employee: z.custom<DutyCoverEmployee>(),
  own: z.boolean(),
  timing: timingSchema,
})
export type CoverRow = z.infer<typeof rowSchema>

const isoDate = z.iso.date()

function checkTiming(timing: CoverTiming, path: (string | number)[], context: z.RefinementCtx): void {
  const issue = (field: keyof CoverTiming): void => context.addIssue({ code: 'custom', path: [...path, field] })
  if (!isoDate.safeParse(timing.startDate).success) issue('startDate')
  if (!isoDate.safeParse(timing.endDate).success) issue('endDate')
  if (timing.wholeDays && wholeDaysAvailable(timing.mode, timing.crewId)) return
  if (!timing.startTime) issue('startTime')
  if (!timing.endTime) issue('endTime')
}

export const draftSchema = z.object({
  unit: z.string().trim().min(1),
  post: z.string().trim(),
  department: z.string().trim(),
  shared: timingSchema,
  rows: z.array(rowSchema).min(1),
  letter: z.boolean(),
  recipient_id: z.number().nullable(),
  manager_id: z.number().nullable(),
  cc: z.array(z.string()),
}).superRefine((draft, context) => {
  // Shared timing matters only while some employee still follows it.
  if (draft.rows.some((row) => !row.own)) checkTiming(draft.shared, ['shared'], context)
  draft.rows.forEach((row, index) => {
    if (row.own) checkTiming(row.timing, ['rows', index, 'timing'], context)
  })
})
export type CoverDraft = z.infer<typeof draftSchema>

/** A new draft. The letter is on by default; only a permitted user can send one. */
export function emptyDraft(letter: { recipientId: number | null; managerId: number | null; cc: string[] }): CoverDraft {
  return {
    unit: '', post: '', department: '', shared: EMPTY_TIMING, rows: [],
    letter: true, recipient_id: letter.recipientId, manager_id: letter.managerId, cc: letter.cc,
  }
}

export interface TimingWindow { start: string; end: string; wholeDays: boolean }

/** The submitted window, or null when it is empty or reversed. */
export function timingWindow(timing: CoverTiming): TimingWindow | null {
  const wholeDays = timing.wholeDays && wholeDaysAvailable(timing.mode, timing.crewId)
  const start = coverBoundary(timing.startDate, timing.startTime, 'start', wholeDays)
  const end = coverBoundary(timing.endDate, timing.endTime, 'end', wholeDays)
  return parseUtcMs(start) < parseUtcMs(end) ? { start, end, wholeDays } : null
}

export function rowTiming(draft: CoverDraft, row: CoverRow): CoverTiming {
  return row.own ? row.timing : draft.shared
}

/** The rows' order is the letter's table order. Every window must be valid. */
export function buildCoverRequest(draft: CoverDraft, windows: readonly TimingWindow[], canLetter: boolean): DutyCoverCreate {
  return {
    to_unit: draft.unit,
    to_post: draft.post || null,
    to_department: draft.department || null,
    items: draft.rows.map((row, index) => {
      const timing = rowTiming(draft, row)
      const window = windows[index]!
      return {
        employee_id: row.employee.employee_id,
        mode: timing.mode,
        whole_days: window.wholeDays,
        starts_at: window.start,
        ends_at: window.end,
        crew_id: timing.mode === 'replacement' && timing.crewId ? Number(timing.crewId) : null,
      }
    }),
    letter: draft.letter && canLetter
      ? { recipient_id: draft.recipient_id, manager_id: draft.manager_id, cc: draft.cc.length ? draft.cc : null }
      : null,
  }
}
