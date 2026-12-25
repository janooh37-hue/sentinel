import { queryOptions, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'

import i18n, { type TFunction } from 'i18next'

import { ACTIVITY_STATEMENT_QUERY } from '@/pages/employees/statement/statementModel'
import { ApiError, apiErrorMessage, multipart, request } from './api'
import type { components } from './api.types'
import type { DocViewerItem } from '@/components/ui/document-viewer-dialog'
import { bidi } from './bidi'
import { fileKindFromName } from './fileTypes'

type Schemas = components['schemas']
export type TrainingKind = Schemas['TrainingListItem']['kind']
export type TrainingListItem = Schemas['TrainingListItem']
export type TrainingCourse = Schemas['TrainingCourseRead']
export type TrainingEnrolment = Schemas['TrainingEnrolmentRead']
export type EmployeeTraining = Schemas['EmployeeTrainingItem']
export type TrainingCourseCreate = Schemas['TrainingCourseCreate']
export type TrainingCourseUpdate = Schemas['TrainingCourseUpdate']
export type TrainingEnrolmentUpdate = Schemas['TrainingEnrolmentUpdate']

export const TRAINING_VIEW_CAP = 'training.view'
export const TRAINING_MANAGE_CAP = 'training.manage'
export const TRAINING_PATH = '/training'

export const COURSE_KINDS = ['weapons', 'new_guard', 'general', 'national_service'] as const satisfies readonly TrainingKind[]

/** National Service stays a leave record, so it opens there. */
export function trainingHref(item: { course_id?: number | null; leave_id?: number | null }): string {
  return item.course_id != null ? `${TRAINING_PATH}/${item.course_id}` : `/leaves?open=${item.leave_id}`
}

export function certificateItem(row: Pick<TrainingEnrolment, 'id' | 'certificate_name' | 'certificate_version'>): DocViewerItem {
  const name = row.certificate_name ?? 'certificate'
  // The version keeps a replaced file from showing the cached old one.
  const url = `/api/v1/training/enrolments/${row.id}/certificate?v=${row.certificate_version ?? ''}`
  const kind = fileKindFromName(name)
  return {
    name,
    kind,
    openUrl: url,
    downloadUrl: url,
    ...(kind === 'pdf' ? { pdfBase64Url: `${url}&encoding=base64` } : { imageUrl: url }),
  }
}

export const trainingApi = {
  create: (body: TrainingCourseCreate) => request<Schemas['TrainingCreated']>('POST', '/training/courses', body),
  update: (id: number, body: TrainingCourseUpdate) => request<TrainingCourse>('PUT', `/training/courses/${id}`, body),
  remove: (id: number) => request<void>('DELETE', `/training/courses/${id}`),
  addEmployees: (id: number, employee_ids: string[]) =>
    request<TrainingCourse>('POST', `/training/courses/${id}/employees`, { employee_ids }),
  removeEmployee: (enrolmentId: number) => request<TrainingCourse>('DELETE', `/training/enrolments/${enrolmentId}`),
  updateEnrolment: (enrolmentId: number, body: TrainingEnrolmentUpdate) =>
    request<TrainingCourse>('PATCH', `/training/enrolments/${enrolmentId}`, body),
  setMissedDays: (enrolmentId: number, days: string[]) =>
    request<TrainingCourse>('PUT', `/training/enrolments/${enrolmentId}/missed-days`, { days }),
  uploadCertificate: (enrolmentId: number, file: File, expiresOn: string) => {
    const form = new FormData()
    form.append('file', file)
    if (expiresOn) form.append('expires_on', expiresOn)
    return multipart<TrainingCourse>(`/training/enrolments/${enrolmentId}/certificate`, form)
  },
}

// National Service rows are leave records, changed on pages that know nothing of
// training, so these two always read again when they open.
export const trainingListQuery = queryOptions({
  staleTime: 0,
  queryKey: ['training', 'list'],
  queryFn: ({ signal }) => request<TrainingListItem[]>('GET', '/training/courses', undefined, signal),
})

export const trainingCourseQuery = (id: number) => queryOptions({
  queryKey: ['training', 'course', id],
  queryFn: ({ signal }) => request<TrainingCourse>('GET', `/training/courses/${id}`, undefined, signal),
})

export const employeeTrainingQuery = (employeeId: string) => queryOptions({
  staleTime: 0,
  queryKey: ['training', 'employee', employeeId],
  queryFn: ({ signal }) =>
    request<EmployeeTraining[]>('GET', `/training/employees/${encodeURIComponent(employeeId)}`, undefined, signal),
})

/** Everything a course can change: its own views, attendance, absences and expiry. */
const AFFECTED = new Set(['training', 'workforce', 'company-stats', 'leaves-list', 'expiry', 'absence-register', 'employee-detail', ACTIVITY_STATEMENT_QUERY, 'employee-leaves', 'dashboard', 'employee-absences', 'employee-absence-episodes'])

function invalidateTraining(qc: QueryClient): void {
  void qc.invalidateQueries({ predicate: (query) => {
    const root = String(query.queryKey[0])
    return AFFECTED.has(root) || root.includes('attendance') || root.includes('timesheet')
  } })
}

export function useTrainingMutation<Input, Result>(mutationFn: (input: Input) => Promise<Result>) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn,
    // Also after a failure: the save may have reached the server, or the course may be gone.
    onSettled: () => invalidateTraining(qc),
  })
}

/** Access ended while the page was open: what is cached must not stay on screen. */
export function accessLost(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403)
}

/** These name the employees who block the save. */
const NAMED_ERRORS = new Set(['TRAINING_OVERLAP', 'LEAVE_DUPLICATE', 'TRAINING_RETURN_BEFORE_START'])

const ERROR_CODES = new Set([
  'TRAINING_DATES_INVALID', 'TRAINING_TOO_LONG', 'TRAINING_NOT_FOUND',
  'TRAINING_ENROLMENT_NOT_FOUND', 'TRAINING_LAST_EMPLOYEE', 'TRAINING_MISSED_DAY_INVALID', 'TRAINING_NOT_STARTED',
  'TRAINING_RETURN_INVALID', 'TRAINING_CERTIFICATE_EMPTY', 'TRAINING_CERTIFICATE_TOO_LARGE',
  'TRAINING_CERTIFICATE_BAD_FORMAT', 'TRAINING_CERTIFICATE_MISSING', 'TRAINING_NOT_ATTENDED',
])

export function trainingErrorMessage(error: unknown): string {
  if (error instanceof ApiError && NAMED_ERRORS.has(error.code)) {
    // Name who blocks the save: among thirty people nobody can guess.
    return i18n.t(`training.errors.${error.code}`, { employees: bidi(String(error.details.employees ?? '')) })
  }
  return apiErrorMessage(error, (code) => ERROR_CODES.has(code) ? `training.errors.${code}` : null)
}

/** The attendance labels of course cover (backend `TRAINING_LEAVE_TYPES`), which name the course type themselves. */
const COVER_LABELS = new Set(['weapons course', 'new guard course', 'training course'])
/** Names the form suggests, in either language: they only repeat the type. */
const TYPE_NAMES = new Map<string, TrainingKind>([
  ['weapons course', 'weapons'], ['دورة أسلحة', 'weapons'],
  ['new guard course', 'new_guard'], ['دورة الحراس الجدد', 'new_guard'],
  ['training course', 'general'], ['general course', 'general'], ['دورة تدريبية', 'general'],
])

/** A suggested name is stored in its creator's language; show it in the reader's. */
export function courseName(t: TFunction, name: string): string {
  const kind = TYPE_NAMES.get(name.trim().toLowerCase())
  return kind ? t(`training.kind.${kind}`) : name
}

/** True for a name the form suggested for this type, so it can follow a changed type. */
export function isSuggestedName(kind: TrainingKind, name: string): boolean {
  return kind !== 'general' && TYPE_NAMES.get(name.trim().toLowerCase()) === kind
}

/** `Training Course: First aid` → its type and course name; null for any other leave. */
export function trainingLabel(label: string): { type: string; name: string | null } | null {
  const [type, ...rest] = label.split(': ')
  if (!COVER_LABELS.has(type.trim().toLowerCase())) return null
  const name = rest.join(': ').trim()
  return { type: type.trim(), name: name && !TYPE_NAMES.has(name.toLowerCase()) ? name : null }
}

export function isTrainingLabel(label: string): boolean {
  return trainingLabel(label) !== null
}
