import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { DialogBody, DialogFooter, DialogShell, Field, FormAlert, UploadSlot } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { pickEmployeeName } from '@/lib/employeeName'
import { computeDaysBetween, computeEndDate } from '@/lib/leaveDateMath'
import { toast } from '@/lib/toast'
import { courseName, trainingApi, trainingErrorMessage, useTrainingMutation, type TrainingCourse, type TrainingEnrolment } from '@/lib/training'
import { cn } from '@/lib/utils'

import { CourseEmployees } from './CourseEmployees'
import { useDiscardGuard } from './useDiscardGuard'
import { organizationToday, useCourseDates } from './trainingFormat'

interface RowDialogProps {
  course: TrainingCourse
  row: TrainingEnrolment
  onClose: () => void
}

/** One small form: a title naming the person, its fields, Cancel and Save. */
function SmallForm({ title, description, ready, changed, action, onClose, children }: {
  title: string
  description: string
  ready: boolean
  /** Something would be lost by closing. */
  changed: boolean
  action: () => Promise<unknown>
  onClose: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const id = useId()
  const save = useTrainingMutation(action)
  const guard = useDiscardGuard(changed, save.isPending, onClose)
  return (
    <DialogShell open size="md" busy={save.isPending} onOpenChange={(open) => { if (!open) guard.requestClose() }} title={title} description={description}>
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(event) => {
          event.preventDefault()
          if (!ready || save.isPending) return
          save.mutate(undefined, { onSuccess: () => { toast.success(t('training.saved')); guard.release(); onClose() } })
        }}
      >
        <DialogBody>
          {children}
          <FormAlert id={id} message={save.isError ? trainingErrorMessage(save.error) : null} />
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={save.isPending} onClick={guard.requestClose}>{t('common.cancel')}</Button>
          <Button type="submit" disabled={!ready || save.isPending}>{t(save.isPending ? 'common.saving' : 'common.save')}</Button>
        </DialogFooter>
      </form>
      {guard.confirm}
    </DialogShell>
  )
}

function useName(row: TrainingEnrolment): string {
  const { i18n } = useTranslation()
  return pickEmployeeName(row, i18n.language)
}

export function MissedDaysDialog({ course, row, onClose }: RowDialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const format = useCourseDates()
  const last = [course.end_date, organizationToday()].sort()[0]
  const days = Array.from(
    { length: computeDaysBetween(course.start_date, last) },
    (_, index) => computeEndDate(course.start_date, index + 1),
  ).filter((day) => !row.returned_on || day < row.returned_on)
  const [missed, setMissed] = useState(() => new Set(days.length === 1 ? days : row.missed_days))
  const [initial] = useState(missed)
  const all = days.every((day) => missed.has(day))
  return (
    <SmallForm
      title={t('training.missed.title', { name: useName(row) })}
      description={t('training.missed.description')}
      changed={missed.size !== initial.size || [...missed].some((day) => !initial.has(day))}
      ready={missed.size > 0 || row.missed_days.length > 0}
      action={() => trainingApi.setMissedDays(row.id, [...missed].sort())}
      onClose={onClose}
    >
      {days.length > 1 && (
        <Button type="button" variant="link" size="sm" className="self-start px-0" onClick={() => setMissed(new Set(all ? [] : days))}>
          {t(all ? 'training.missed.clear' : 'training.missed.all')}
        </Button>
      )}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {days.map((day) => {
          const on = missed.has(day)
          return (
            <button
              key={day}
              type="button"
              aria-pressed={on}
              onClick={() => setMissed((current) => {
                const next = new Set(current)
                if (!next.delete(day)) next.add(day)
                return next
              })}
              className={cn(
                'min-h-11 rounded-md border px-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none',
                on ? 'bg-destructive/10 font-semibold text-destructive-text' : 'hover:bg-surface-tinted',
              )}
              style={on ? { borderColor: 'var(--destructive)' } : undefined}
            >
              {format.day(day)}
            </button>
          )
        })}
      </div>
    </SmallForm>
  )
}

export function CertificateDialog({ row, onClose }: Omit<RowDialogProps, 'course'>): React.JSX.Element {
  const { t } = useTranslation()
  const id = useId()
  const [file, setFile] = useState<File | null>(null)
  const [expires, setExpires] = useState(row.certificate_expires_on ?? '')
  return (
    <SmallForm
      title={t('training.certificate.title', { name: useName(row) })}
      description={t('training.certificate.description')}
      changed={file !== null || expires !== (row.certificate_expires_on ?? '')}
      ready={file !== null || (row.has_certificate && expires !== (row.certificate_expires_on ?? ''))}
      action={() => file
        ? trainingApi.uploadCertificate(row.id, file, expires)
        : trainingApi.updateEnrolment(row.id, { certificate_expires_on: expires || null })}
      onClose={onClose}
    >
      <UploadSlot
        label={t(row.has_certificate ? 'training.certificate.replace' : 'training.certificate.choose')}
        hint={t('training.certificate.hint')}
        accept=".pdf,.png,.jpg,.jpeg,.webp"
        file={file}
        onFile={(next) => {
          setFile(next)
          // The old expiry date belongs to the old certificate.
          if (expires === row.certificate_expires_on) setExpires('')
        }}
        onClear={() => { setFile(null); setExpires(expires || (row.certificate_expires_on ?? '')) }}
        clearLabel={t('common.remove')}
      />
      <Field id={id} label={t('training.certificate.expires')}>
        <Input id={id} type="date" dir="ltr" value={expires} onChange={(event) => setExpires(event.target.value)} />
      </Field>
    </SmallForm>
  )
}

export function ReturnDialog({ course, row, onClose }: RowDialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const id = useId()
  const min = computeEndDate(course.start_date, 2)
  const [date, setDate] = useState(row.returned_on ?? '')
  const valid = date === '' ? row.returned_on != null : date >= min && date <= course.end_date
  return (
    <SmallForm
      title={t('training.return.title', { name: useName(row) })}
      description={t('training.return.description')}
      ready={valid}
      changed={date !== (row.returned_on ?? '')}
      action={() => trainingApi.updateEnrolment(row.id, { returned_on: date || null })}
      onClose={onClose}
    >
      <Field id={id} label={t('training.return.date')}>
        <Input id={id} type="date" dir="ltr" min={min} max={course.end_date} value={date} onChange={(event) => setDate(event.target.value)} />
      </Field>
    </SmallForm>
  )
}

export function AddEmployeesDialog({ course, onClose }: Omit<RowDialogProps, 'row'>): React.JSX.Element {
  const { t } = useTranslation()
  const [ids, setIds] = useState<string[]>([])
  return (
    <SmallForm
      title={t('training.addEmployees')}
      description={courseName(t, course.name)}
      ready={ids.length > 0}
      changed={ids.length > 0}
      action={() => trainingApi.addEmployees(course.id, ids)}
      onClose={onClose}
    >
      <div className="min-h-72">
        <CourseEmployees value={ids} onChange={setIds} exclude={course.enrolments.map((row) => row.employee_id)} />
      </div>
    </SmallForm>
  )
}
