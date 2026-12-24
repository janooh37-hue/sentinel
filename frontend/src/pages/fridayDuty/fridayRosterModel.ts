import type { FridayEdit, FridayMemberWrite, FridayPerson, FridayWeek } from '@/lib/fridayDutyApi'
import { searchKey } from '@/lib/searchKey'

/** The first Friday the backend can record (`FIRST_RECORDED`). */
export const FIRST_FRIDAY = '2026-05-15'
export const FRIDAY_HOURS = '07:00–11:30'

export function isRosterFriday(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < FIRST_FRIDAY) return false
  const date = new Date(value)
  return date.getUTCDay() === 5 && date.toISOString().slice(0, 10) === value
}

export function shiftRosterDay(day: string, days: number): string {
  const date = new Date(day)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

export function monthSpan(day: string, offset = 0): { start: string; end: string } {
  const month = new Date(`${day.slice(0, 7)}-01`)
  month.setUTCMonth(month.getUTCMonth() + offset)
  const start = month.toISOString().slice(0, 10)
  month.setUTCMonth(month.getUTCMonth() + 1, 0)
  return { start, end: month.toISOString().slice(0, 10) }
}

/** Default to the next Friday on the same rotation, never a past Friday. */
export function duplicateTarget(source: string): string {
  const today = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeZone: 'Asia/Dubai' }).format(new Date())
  const first = shiftRosterDay(source, 14)
  if (first >= today) return first
  const elapsedDays = (Date.parse(today) - Date.parse(first)) / 86_400_000
  return shiftRosterDay(first, 14 * Math.ceil(elapsedDays / 14))
}

/** The Friday the backend opens when no day is selected: today or the next Friday. */
export function upcomingRosterDay(now: Date = new Date()): string {
  const today = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeZone: 'Asia/Dubai' }).format(now)
  return shiftRosterDay(today, (5 - new Date(today).getUTCDay() + 7) % 7)
}

export function employeeName(row: FridayPerson, ar: boolean): string {
  return (ar ? row.name_ar || row.name_en : row.name_en || row.name_ar) || row.employee_id
}

export function employeePosition(row: FridayPerson, ar: boolean): string {
  return ar ? row.position_ar || row.position_en : row.position_en || row.position_ar
}

function latinDigits(value: string): string {
  return value.replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) & 0xf))
}

export function rosterSearchTerms(query: string): string[] {
  return searchKey(latinDigits(query)).split(/\s+/).filter(Boolean)
}

export function matchesEmployee(row: FridayPerson, terms: readonly string[]): boolean {
  if (terms.length === 0) return true
  const index = searchKey(`${row.name_ar} ${row.name_en} ${row.employee_id} ${row.employee_id.replace(/[-\s]/g, '')}`)
  return terms.every((term) => index.includes(term))
}

export function matchPastedMembers(input: string, members: readonly FridayMemberWrite[]): { ids: Set<string>; unknown: string[] } {
  // Bare digits mean a G number; a T number is always written with its letter.
  const key = (id: string) => latinDigits(id).toUpperCase().replace(/^G[-\s]*/, '').replace(/^T[-\s]+/, 'T')
  const byKey = new Map(members.map((member) => [key(member.employee_id), member.employee_id]))
  const ids = new Set<string>()
  const unknown = new Set<string>()
  for (const token of input.trim().replace(/(?<![\p{L}\p{N}])([GT])[-\s]+(?=\d|[٠-٩۰-۹])/giu, '$1').split(/[\s,،;؛]+/)) {
    if (!token) continue
    const id = byKey.get(key(token))
    if (id) ids.add(id)
    else unknown.add(token)
  }
  return { ids, unknown: [...unknown] }
}

/** A/B assignment and leave/rest are server facts rather than weekly overrides. */
export function canSetWorking(row: FridayPerson): boolean {
  return (row.status === 'work' || row.status === 'off') && !row.changes.includes('assignment')
}

export function applyRosterEdits(week: FridayWeek, edits: FridayEdit[] | null): FridayPerson[] {
  if (!edits) return week.rows
  const byId = new Map(week.rows.map((row) => [row.employee_id, row]))
  return edits.map((edit) => {
    const row = byId.get(edit.employee_id)!
    if (edit === row.edit) return row
    // On a past Friday, whoever scanned or was already recorded was on duty; the reason can be added in their details.
    const came = !!row.on_record
    const working = edit.working ?? (row.group === week.group || came)
    const status = canSetWorking(row) ? (working ? 'work' : 'off') : row.status
    return {
      ...row,
      edit,
      status,
      cover: status === 'work' && row.group !== week.group && (edit.reason ?? (came ? null : 'cover')) === 'cover',
      branch: edit.branch?.trim() || (row.edit.branch ? row.group_branch || row.department : row.branch),
      post: edit.post?.trim() || (row.edit.post ? row.duty_post : row.post),
    }
  })
}

/** The timesheet designation that sets a person's place when sorting. */
export function employeeDesignation(row: FridayPerson, ar: boolean): string {
  return (ar ? row.designation_ar || row.designation_en : row.designation_en || row.designation_ar) ?? ''
}

/**
 * Highest designation first inside each branch. Branches keep the order the paper prints them in.
 * The paper lists annual leave as one section across branches, so those people are sorted together.
 */
export function sortByDesignation(rows: readonly FridayPerson[]): FridayPerson[] {
  const branches = new Map<string, FridayPerson[]>()
  for (const row of [...rows.filter(({ status }) => status === 'work'), ...rows]) {
    if (!branches.has(row.branch)) branches.set(row.branch, [])
  }
  const annual: FridayPerson[] = []
  for (const row of rows) (row.status === 'annual' ? annual : branches.get(row.branch)!).push(row)
  return [...branches.values(), annual].flatMap((people) =>
    people.sort((a, b) => (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER)))
}

export function sameRosterEdits(week: FridayWeek, edits: readonly FridayEdit[]): boolean {
  return week.rows.length === edits.length && week.rows.every(({ edit }, index) => {
    const next = edits[index]
    return edit.employee_id === next.employee_id &&
      (edit.working ?? null) === (next.working ?? null) &&
      (edit.reason ?? null) === (next.reason ?? null) &&
      (edit.post ?? null) === (next.post ?? null) &&
      (edit.branch ?? null) === (next.branch ?? null)
  })
}

/** Keep new employees and the destination's eligibility. Copying never submits. */
export function duplicateRoster(source: FridayWeek, target: FridayWeek, withOverrides: boolean): FridayEdit[] {
  const targets = new Map(target.rows.map((row) => [row.employee_id, row]))
  const edits: FridayEdit[] = []
  for (const previous of source.rows) {
    const row = targets.get(previous.employee_id)
    if (!row) continue
    targets.delete(row.employee_id)
    const edit = previous.edit
    const extra = !!edit.reason && previous.status === 'work'
    edits.push(withOverrides
      ? {
          employee_id: row.employee_id,
          // Recorded extra duty keeps a reason without an explicit choice.
          working: canSetWorking(row) ? edit.working ?? (extra ? true : row.edit.working) : row.edit.working,
          // Copying a penalty as cover would grant rest nobody approved.
          reason: canSetWorking(row) && extra ? edit.reason : row.edit.reason,
          post: edit.post ?? row.edit.post,
          branch: edit.branch ?? row.edit.branch,
        }
      : row.edit)
  }
  for (const row of targets.values()) edits.push(row.edit)
  return edits
}
