import { ApiError, apiErrorMessage, request, requestFile } from '@/lib/api'
import type { components } from '@/lib/api.types'

type Schemas = components['schemas']
export type FridayEdit = Schemas['FridayEdit']
export type FridayGroupsWrite = Schemas['FridayGroupsWrite']
export type FridayMemberWrite = Schemas['FridayMemberWrite']
export type FridayPerson = Schemas['FridayPerson']
export type FridaySummary = Schemas['FridaySummary']
export type FridayWeek = Schemas['FridayWeek']
export type FridayWrite = Schemas['FridayWrite']
export type FridayExport = 'pdf' | 'xlsx'
export type FridayAccess = 'view' | 'manage'
export type FridayWeekSelection = { day?: string; revision?: number; revise?: boolean }

const prefix = '/friday-duty'

function fridayPath(path: string, { day, revision, revise }: FridayWeekSelection): string {
  const params = new URLSearchParams()
  if (day) params.set('day', day)
  if (revision !== undefined) params.set('revision', String(revision))
  if (revise) params.set('revise', 'true')
  return `${prefix}/${path}${params.size ? `?${params}` : ''}`
}

const fridayErrorKeys: Record<string, string> = {
  FRIDAY_STALE: 'fridayDuty.errors.stale',
  FRIDAY_REST_CONFLICT: 'fridayDuty.errors.restConflict',
  FRIDAY_CLOSED: 'fridayDuty.errors.closed',
  FRIDAY_NO_WORK: 'fridayDuty.errors.noWork',
  FRIDAY_INVALID: 'fridayDuty.errors.invalid',
  FRIDAY_NOT_ISSUED: 'fridayDuty.errors.notFound',
  FRIDAY_ATTENDANCE_CONFLICT: 'fridayDuty.errors.attendanceConflict',
  FRIDAY_CORRECTION_CONFLICT: 'fridayDuty.errors.correctionConflict',
}

export function fridayErrorMessage(error: unknown): string {
  return apiErrorMessage(error, (code) => fridayErrorKeys[code])
}

export function fridayAccessLost(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403)
}

export function fridayNotIssued(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'FRIDAY_NOT_ISSUED'
}

export function fridayWeekKey({ day, revision }: FridayWeekSelection, access: FridayAccess = 'manage') {
  return ['friday-duty', 'week', day ?? null, revision ?? null, access] as const
}

export function fridayHistoryKey(access: FridayAccess = 'manage') {
  return ['friday-duty', 'history', access] as const
}

export const fridayDutyApi = {
  week: (selection: FridayWeekSelection = {}, signal?: AbortSignal) =>
    request<FridayWeek>('GET', fridayPath('week', selection), undefined, signal),
  groups: (day: string, body: FridayGroupsWrite) =>
    request<FridayWeek>('PUT', fridayPath('groups', { day }), body),
  save: (day: string, body: FridayWrite) =>
    request<FridayWeek>('PUT', fridayPath('week', { day }), body),
  history: (signal?: AbortSignal) =>
    request<FridaySummary[]>('GET', `${prefix}/history`, undefined, signal),
  export: (kind: FridayExport, day: string, revision: number, signal?: AbortSignal) =>
    requestFile(fridayPath(`export/${kind}`, { day, revision }), `friday-duty-${day}-r${revision}.${kind}`, { signal }),
  preview: (day: string, body: FridayWrite, signal?: AbortSignal) =>
    requestFile(fridayPath('preview', { day }), `friday-duty-${day}-draft.pdf`, { body, signal }),
}
