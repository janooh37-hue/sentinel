/** One course: who is on it, who missed days, and whose certificate is still due. */
import { useQuery } from '@tanstack/react-query'
import { Award, CalendarX, ChevronLeft, ChevronRight, Eye, MoreHorizontal, Pencil, Trash2, Undo2, Upload, UserMinus, UserPlus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { DocumentViewerDialog } from '@/components/ui/document-viewer-dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { IconAction } from '@/components/ui/icon-action'
import { ApiError } from '@/lib/api'
import { ARMORY_EDIT_CAP } from '@/lib/armory'
import { pickEmployeeName } from '@/lib/employeeName'
import { toast } from '@/lib/toast'
import { accessLost, certificateItem, courseName, TRAINING_MANAGE_CAP, TRAINING_PATH, trainingApi, trainingCourseQuery, trainingErrorMessage, useTrainingMutation, type TrainingCourse, type TrainingEnrolment } from '@/lib/training'
import { useUrlOverlay } from '@/lib/urlState'
import { useCapabilities } from '@/lib/useCapabilities'
import { NotFoundPage } from '@/pages/NotFoundPage'
import { PageError } from '@/pages/PageError'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'

import { CourseDialog } from './CourseDialog'
import { AddEmployeesDialog, CertificateDialog, MissedDaysDialog, ReturnDialog } from './EnrolmentDialogs'
import { courseState, organizationToday, useCourseDates } from './trainingFormat'

type CourseTask = 'edit' | 'add' | 'delete'
type PersonTask = 'missed' | 'certificate' | 'return' | 'remove' | 'view'

export function CoursePage(): React.JSX.Element {
  const id = Number(useParams<{ id: string }>().id)
  const { t } = useTranslation()
  const query = useQuery({ ...trainingCourseQuery(id), enabled: Number.isSafeInteger(id) })
  if (!Number.isSafeInteger(id) || (query.error instanceof ApiError && query.error.status === 404)) return <NotFoundPage />
  if (query.data && !accessLost(query.error)) return <Course key={query.data.id} course={query.data} onRetry={query.isError ? query.refetch : undefined} />
  if (query.isError) return <PageError error={query.error} retry={query.refetch} />
  return (
    <div className="flex-1 bg-background">
      <p role="status" className="py-12 text-center text-sm text-muted-foreground">{t('common.loading')}</p>
    </div>
  )
}

function Course({ course, onRetry }: {
  course: TrainingCourse
  /** The last refresh failed. */
  onRetry?: () => unknown
}): React.JSX.Element {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { has } = useCapabilities()
  const canManage = has(TRAINING_MANAGE_CAP)
  const format = useCourseDates()
  // In the URL, so Back on a phone closes the dialog instead of leaving the course.
  const { value: task, open, close } = useUrlOverlay('action', ['person'])
  const personId = Number(useSearchParams()[0].get('person'))
  const openCourse = (next: CourseTask): void => open(next, { person: null })
  const openPerson = (next: PersonTask, rowId: number): void => open(next, { person: String(rowId) })
  // Messages belong to each request: mutate()'s own callbacks fire only for the last one.
  const act = useTrainingMutation((action: () => Promise<unknown>) => action().then(
    () => toast.success(t('training.saved')),
    (error: unknown) => { toast.error(trainingErrorMessage(error)); throw error },
  ))
  const run = (action: () => Promise<unknown>, done?: () => void): void => act.mutate(action, { onSuccess: done })
  const row = course.enrolments.find((item) => item.id === personId)
  const kind = t(`training.kind.${course.kind}`)
  const title = courseName(t, course.name)

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[1100px] flex-1 px-3 pb-10 pt-4 sm:px-6 md:px-8 md:pt-6">
        <Link to={TRAINING_PATH} className="mb-2 inline-flex items-center gap-1.5 text-sm font-medium text-primary-text hover:underline pointer-coarse:min-h-11">
          <ChevronLeft className="size-3.5 rtl:hidden" aria-hidden /><ChevronRight className="hidden size-3.5 rtl:block" aria-hidden />
          {t('training.title')}
        </Link>
        {onRetry && <DashboardAlert className="mb-3" message={t('common.refreshFailed')} onRetry={onRetry} />}
        <header className="mb-5 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-[1.4em] font-bold leading-snug wrap-anywhere"><bdi>{title}</bdi></h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {[title === kind ? null : kind, format.range(course.start_date, course.end_date), t('training.people', { count: course.enrolments.length }), t(`training.state.${courseState(course)}`)].filter(Boolean).join(' · ')}
            </p>
          </div>
          {canManage && (
            <div className="flex items-center gap-2">
              <Button onClick={() => openCourse('add')}><UserPlus className="size-4" aria-hidden />{t('training.addEmployees')}</Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconAction aria-label={t('training.courseActions')} className="pointer-coarse:size-11"><MoreHorizontal className="size-4" aria-hidden /></IconAction>
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuItem onSelect={() => openCourse('edit')}><Pencil className="size-4" aria-hidden />{t('training.form.editTitle')}</DropdownMenuItem>
                  <DropdownMenuItem variant="danger" onSelect={() => openCourse('delete')}><Trash2 className="size-4" aria-hidden />{t('training.delete.title')}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        </header>

        <ul className="divide-y divide-hairline overflow-hidden rounded-lg border border-hairline bg-surface">
          {course.enrolments.map((item) => (
            <Person key={item.id} course={course} row={item} canManage={canManage} openPerson={openPerson} run={run} />
          ))}
        </ul>
      </div>

      {canManage && task === 'edit' && <CourseDialog course={course} onClose={close} />}
      {canManage && task === 'add' && <AddEmployeesDialog course={course} onClose={close} />}
      {canManage && row && task === 'missed' && <MissedDaysDialog course={course} row={row} onClose={close} />}
      {canManage && row && task === 'certificate' && <CertificateDialog row={row} onClose={close} />}
      {canManage && row && task === 'return' && <ReturnDialog course={course} row={row} onClose={close} />}
      {row?.has_certificate && task === 'view' && <DocumentViewerDialog items={[certificateItem(row)]} onClose={close} />}
      <ConfirmDialog
        open={canManage && (task === 'delete' || (task === 'remove' && row !== undefined))}
        onOpenChange={(open) => { if (!open) close() }}
        destructive
        title={t(task === 'remove' ? 'training.remove.title' : 'training.delete.title')}
        description={t(task === 'remove' ? 'training.remove.description' : 'training.delete.description')}
        confirmLabel={t(task === 'remove' ? 'common.remove' : 'common.delete')}
        onConfirm={() => {
          if (task === 'remove' && row) run(() => trainingApi.removeEmployee(row.id))
          else run(() => trainingApi.remove(course.id), () => void navigate(TRAINING_PATH, { replace: true }))
        }}
      />
    </div>
  )
}

function Person({ course, row, canManage, openPerson, run }: {
  course: TrainingCourse
  row: TrainingEnrolment
  canManage: boolean
  openPerson: (task: PersonTask, rowId: number) => void
  run: (action: () => Promise<unknown>) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const format = useCourseDates()
  const name = pickEmployeeName(row, i18n.language)
  const started = course.start_date <= organizationToday()
  const armory = course.kind === 'weapons' && row.passed && has(ARMORY_EDIT_CAP)
  const attendance = !started ? '—'
    : row.missed_all ? t('training.attendance.missedAll')
    : row.missed_days.length === 1 ? t('training.attendance.missedOn', { date: format.day(row.missed_days[0]) })
    : row.missed_days.length > 1 ? t('training.attendance.missedCount', { count: row.missed_days.length })
    : row.returned_on ? null
    : t('training.attendance.attended')
  const missed = row.missed_days.length > 0
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
      <span className="min-w-0 flex-1 basis-52 max-md:basis-[calc(100%-4rem)]">
        {has('employees.view')
          ? <Link to={`/employees/${encodeURIComponent(row.employee_id)}`} className="block truncate text-sm font-semibold hover:underline"><bdi>{name}</bdi></Link>
          : <span className="block truncate text-sm font-semibold"><bdi>{name}</bdi></span>}
        <bdi dir="ltr" className="font-mono text-xs text-muted-foreground">{row.employee_id}</bdi>
      </span>
      <span className={`text-sm max-md:order-1 md:w-44 ${missed ? 'font-medium text-destructive-text' : 'text-muted-foreground'}`}>{attendance}
        {started && row.returned_on && <span className="block font-normal text-muted-foreground">{t('training.attendance.returned', { date: format.day(row.returned_on) })}</span>}
      </span>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm max-md:order-1 md:w-56">
        {row.passed && <span className="inline-flex items-center gap-1 font-medium text-success"><Award className="size-4" aria-hidden />{t('training.passed')}</span>}
        {row.has_certificate ? (
          <Button variant="link" size="sm" className="px-0" onClick={() => openPerson('view', row.id)}>{t('training.certificate.view')}</Button>
        ) : row.waiting ? (
          canManage
            ? <Button variant="secondary" size="sm" onClick={() => openPerson('certificate', row.id)}><Upload className="size-3.5" aria-hidden />{t('training.certificate.upload')}</Button>
            : <span className="text-warning">{t('training.waiting')}</span>
        ) : null}
      </span>
      {canManage && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconAction aria-label={t('training.personActions', { name })} className="pointer-coarse:size-11"><MoreHorizontal className="size-4" aria-hidden /></IconAction>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {started && <DropdownMenuItem onSelect={() => openPerson('missed', row.id)}><CalendarX className="size-4" aria-hidden />{t(missed ? 'training.missed.change' : 'training.missed.mark')}</DropdownMenuItem>}
            {missed && <DropdownMenuItem onSelect={() => run(() => trainingApi.setMissedDays(row.id, []))}><Undo2 className="size-4" aria-hidden />{t('training.missed.undo')}</DropdownMenuItem>}
            {started && (row.passed || !row.missed_all) && <DropdownMenuItem onSelect={() => run(() => trainingApi.updateEnrolment(row.id, { passed: !row.passed }))}><Award className="size-4" aria-hidden />{t(row.passed ? 'training.unpass' : 'training.pass')}</DropdownMenuItem>}
            {row.has_certificate && <DropdownMenuItem onSelect={() => openPerson('view', row.id)}><Eye className="size-4" aria-hidden />{t('training.certificate.view')}</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => openPerson('certificate', row.id)}><Upload className="size-4" aria-hidden />{t(row.has_certificate ? 'training.certificate.change' : 'training.certificate.upload')}</DropdownMenuItem>
            {course.start_date < course.end_date && <DropdownMenuItem onSelect={() => openPerson('return', row.id)}><Undo2 className="size-4" aria-hidden />{t('training.return.action')}</DropdownMenuItem>}
            {course.enrolments.length > 1 && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="danger" onSelect={() => openPerson('remove', row.id)}><UserMinus className="size-4" aria-hidden />{t('training.remove.title')}</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {armory && (
        <p className="order-1 basis-full text-xs text-muted-foreground">
          {t('training.armoryHint')}{' '}
          <Link to={`/holdings/armory?tab=guards&guard=${encodeURIComponent(row.employee_id)}`} className="font-medium text-primary-text underline">{t('training.armory')}</Link>
        </p>
      )}
    </li>
  )
}
