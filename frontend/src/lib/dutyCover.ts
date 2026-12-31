import { ApiError, apiErrorMessage, request } from './api'
import type { components } from './api.types'
import { canOpenPapers, canWriteCategory } from './paperAccess'

export const DUTY_COVER_MANAGE_CAP = 'workforce.duty_cover.manage'
export const DUTY_COVER_RECEIVE_CAP = 'workforce.people.view'
export const DUTY_COVER_READ_CAPS = [DUTY_COVER_RECEIVE_CAP, DUTY_COVER_MANAGE_CAP] as const
export const DUTY_TRANSFER_CAPS = ['documents.generate', 'documents.duty_transfer'] as const
export const DUTY_LOCATIONS_PATH = '/duty-locations'
export const DUTY_COVER_SERVICE_PATH = '/services/temporary-duty-cover'

export function canViewDutyCover(has: (capability: string) => boolean): boolean {
  return DUTY_COVER_READ_CAPS.some(has)
}

export function canUsePermanentDutyRoster(has: (capability: string) => boolean): boolean {
  return DUTY_TRANSFER_CAPS.every(has)
}

export function canOpenDutyLocations(has: (capability: string) => boolean): boolean {
  return canUsePermanentDutyRoster(has)
}

export function canIssueDutyCoverLetter(has: (capability: string) => boolean): boolean {
  return (
    has('documents.generate') &&
    has('books.service.General Book') &&
    canWriteCategory(has, '12/1') &&
    canOpenDutyCoverLetter(has)
  )
}

/** The server sends each letter's id only to someone who may open that letter. */
export function canOpenDutyCoverLetter(has: (capability: string) => boolean): boolean {
  return canOpenPapers(has) && has('books.servicerecords.General Book')
}

type Schemas = components['schemas']
export type DutyCover = Schemas['DutyCoverRead']
export type DutyCoverEvent = Schemas['DutyCoverEventRead']
export type DutyCoverStateParam = 'open' | 'ended'
export type DutyCoverCreate = Schemas['DutyCoverCreate']
export type DutyCoverBatch = Schemas['DutyCoverBatchRead']
export type DutyCoverEmployee = Schemas['DutyCoverEmployeeRead']
export type DutyCoverCrew = Schemas['DutyCoverCrewRead']
export type DutyCoverLetter = Schemas['DutyTransferResult']
export type DutyCoverLetterRequest = Schemas['DutyCoverLetterRequest']

const COVER_PATH = '/duty/covers'

export const dutyCoverApi = {
  list: (employeeId?: string, state?: DutyCoverStateParam, signal?: AbortSignal) => {
    const params = new URLSearchParams()
    if (employeeId) params.set('employee_id', employeeId)
    if (state) params.set('state', state)
    const query = params.toString()
    return request<DutyCover[]>('GET', query ? `${COVER_PATH}?${query}` : COVER_PATH, undefined, signal)
  },
  events: (id: number, signal?: AbortSignal) => request<DutyCoverEvent[]>('GET', `${COVER_PATH}/${id}/events`, undefined, signal),
  employees: (q?: string) => request<DutyCoverEmployee[]>(
    'GET', q ? `${COVER_PATH}/manageable?${new URLSearchParams({ q })}` : `${COVER_PATH}/manageable`,
  ),
  employee: (id: string) => request<DutyCoverEmployee>('GET', `${COVER_PATH}/manageable/${encodeURIComponent(id)}`),
  destinationPosts: () => request<Record<string, string[]>>('GET', `${COVER_PATH}/destination-posts`),
  crews: () => request<DutyCoverCrew[]>('GET', `${COVER_PATH}/crews`),
  create: (body: DutyCoverCreate) => request<DutyCoverBatch>('POST', COVER_PATH, body),
  extend: (id: number, body: Schemas['DutyCoverExtend']) => request<DutyCover>('POST', `${COVER_PATH}/${id}/extend`, body),
  returnEarly: (id: number) => request<DutyCover>('POST', `${COVER_PATH}/${id}/return`),
  cancel: (id: number) => request<DutyCover>('POST', `${COVER_PATH}/${id}/cancel`),
  letter: (id: number, body: DutyCoverLetterRequest) => request<DutyCoverLetter>('POST', `${COVER_PATH}/${id}/letter`, body),
}

const ERROR_KEYS: Readonly<Record<string, string>> = {
  DUTY_COVER_NOT_FOUND: 'notFound',
  DUTY_COVER_LETTER_UNAVAILABLE: 'letterUnavailable',
  DUTY_COVER_INVALID_WINDOW: 'window',
  DUTY_COVER_PARTIAL_SHIFT: 'partialShift',
  DUTY_COVER_CREW_REQUIRED: 'crewRequired',
  DUTY_COVER_INVALID_CREW: 'invalidCrew',
  DUTY_COVER_INVALID_LOCATION: 'invalidLocation',
  DUTY_COVER_INVALID_DEPARTMENT: 'invalidDepartment',
  DUTY_COVER_EMPLOYEE_INELIGIBLE: 'ineligible',
  DUTY_COVER_LEAVE_CONFLICT: 'leaveConflict',
  DUTY_COVER_HOME_ATTENDANCE_CONFLICT: 'homeAttendanceConflict',
  DUTY_COVER_OVERLAP: 'overlap',
  DUTY_COVER_STATE: 'state',
  DUTY_COVER_DUPLICATE_EMPLOYEE: 'duplicate',
}

export function dutyCoverErrorMessage(error: unknown): string {
  return apiErrorMessage(error, (code) => ERROR_KEYS[code] && `dutyLocations.cover.errors.${ERROR_KEYS[code]}`)
}

/** The batch row the server refused, when it names one. */
export function dutyCoverErrorEmployee(error: unknown): string | null {
  const employeeId = error instanceof ApiError ? error.details.employee_id : undefined
  return typeof employeeId === 'string' ? employeeId : null
}
