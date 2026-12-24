import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { DialogBody, DialogFooter, DialogShell, Field, FieldGrid, FormAlert } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { computeDaysBetween, computeEndDate } from '@/lib/leaveDateMath'
import { toast } from '@/lib/toast'
import { COURSE_KINDS, isSuggestedName, trainingApi, trainingErrorMessage, useTrainingMutation, type TrainingCourse, type TrainingKind } from '@/lib/training'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'

import { organizationToday } from './trainingFormat'
import { CourseEmployees } from './CourseEmployees'
import { useDiscardGuard } from './useDiscardGuard'

/** Days suggested until somebody sets the last day: two weeks of service, else one day. */
const defaultDays = (kind: TrainingKind | null): number => kind === 'national_service' ? 14 : 1

interface Props {
  onClose: () => void
  /** Editing changes the course itself; its employees are managed on its page. */
  course?: TrainingCourse
  employeeId?: string | null
  /** Leaves for the new course's page, which also closes this dialog. */
  onCreated?: (courseId: number) => void
}

export function CourseDialog({ onClose, course, employeeId, onCreated }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const id = useId()
  const [kind, setKind] = useState<TrainingKind | null>(course?.kind ?? null)
  // No type is preselected: a course saved under the wrong one is mislabelled everywhere.
  // Null follows the type's own name until the operator writes one.
  const [typedName, setTypedName] = useState<string | null>(
    course && !isSuggestedName(course.kind, course.name) ? course.name : null,
  )
  const [start, setStart] = useState(course?.start_date ?? organizationToday())
  const [pickedEnd, setPickedEnd] = useState<string | null>(course?.end_date ?? null)
  const [notes, setNotes] = useState('')
  const [certificate, setCertificate] = useState(course?.certificate_expected ?? false)
  const [employees, setEmployees] = useState<string[]>(employeeId ? [employeeId] : [])

  const service = kind === 'national_service'
  const kinds = COURSE_KINDS.filter((item) => item !== 'national_service' || (!course && has('leaves.view') && has('leaves.create')))
  const name = typedName ?? (kind === null || kind === 'general' ? '' : t(`training.kind.${kind}`))
  const end = pickedEnd ?? computeEndDate(start, defaultDays(kind))
  const days = start && end ? computeDaysBetween(start, end) : 0

  const entered = JSON.stringify([kind, name, start, end, notes, certificate, employees])
  const [initial] = useState(entered)

  const save = useTrainingMutation(async () => {
    if (course) {
      await trainingApi.update(course.id, { kind: kind as TrainingCourse['kind'], name: name.trim(), start_date: start, end_date: end, certificate_expected: certificate })
      return null
    }
    return trainingApi.create({
      kind: kind!,
      name: service ? null : name.trim(),
      start_date: start,
      end_date: end,
      certificate_expected: service || certificate,
      employee_ids: employees,
      notes: service ? notes.trim() || null : null,
    })
  })
  const guard = useDiscardGuard(entered !== initial, save.isPending, onClose)
  const ready = Boolean(kind && (service || name.trim()) && days > 0 && (course || employees.length > 0))

  function submit(event: React.FormEvent): void {
    event.preventDefault()
    if (!ready || save.isPending) return
    save.mutate(undefined, {
      onSuccess: (created) => {
        toast.success(t('training.saved'))
        guard.release()
        // One navigation only: closing goes back, and would undo the move to the course.
        if (created?.course_id != null && onCreated) onCreated(created.course_id)
        else onClose()
      },
    })
  }

  return (
    <DialogShell
      open
      size="md"
      busy={save.isPending}
      onOpenChange={(open) => { if (!open) guard.requestClose() }}
      title={t(course ? 'training.form.editTitle' : 'training.new')}
      description={t('training.form.description')}
      onOpenAutoFocus={(event) => {
        // A focus ring on the first type would read as already chosen.
        event.preventDefault()
        ;(event.currentTarget as HTMLElement).focus()
      }}
    >
      <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
        <DialogBody>
          <fieldset>
            <legend className="mb-1.5 text-sm font-medium">{t('training.form.kind')}</legend>
            <div className="grid grid-cols-2 gap-2">
              {kinds.map((item) => (
                <label
                  key={item}
                  className={cn(
                    'flex min-h-11 cursor-pointer items-center justify-center rounded-md border px-3 text-center text-sm font-medium transition-colors hover:bg-surface-tinted',
                    'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring motion-reduce:transition-none',
                    kind === item && 'bg-primary-soft text-primary-on-soft',
                  )}
                  style={kind === item ? { borderColor: 'var(--primary)' } : undefined}
                >
                  <input type="radio" name={`${id}-kind`} className="sr-only" checked={kind === item} onChange={() => setKind(item)} />
                  {t(`training.kind.${item}`)}
                </label>
              ))}
            </div>
          </fieldset>
          {!service && (
            <Field id={`${id}-name`} label={t('training.form.name')}>
              <Input
                id={`${id}-name`}
                dir="auto"
                maxLength={200}
                value={name}
                placeholder={t('training.form.namePlaceholder')}
                onChange={(event) => setTypedName(event.target.value)}
              />
            </Field>
          )}
          {/* Above the dates so the open result list has room inside the dialog. */}
          {!course && <CourseEmployees value={employees} onChange={setEmployees} />}
          <FieldGrid>
            <Field id={`${id}-start`} label={t('training.form.start')}>
              <Input id={`${id}-start`} type="date" dir="ltr" value={start} onChange={(event) => setStart(event.target.value)} />
            </Field>
            <Field id={`${id}-end`} label={t('training.form.end')}>
              <Input id={`${id}-end`} type="date" dir="ltr" min={start} value={end} onChange={(event) => setPickedEnd(event.target.value)} />
            </Field>
          </FieldGrid>
          <p role="status" className={cn('-mt-2 text-xs', days < 1 && start && end ? 'text-destructive-text' : 'text-muted-foreground')}>
            {days > 0 ? t('training.days', { count: days }) : start && end ? t('training.errors.TRAINING_DATES_INVALID') : ''}
          </p>
          {service && (
            <Field id={`${id}-notes`} label={t('training.form.notes')}>
              <Input id={`${id}-notes`} dir="auto" maxLength={2000} value={notes} onChange={(event) => setNotes(event.target.value)} />
            </Field>
          )}
          {!service && (
            <label className="flex min-h-9 cursor-pointer items-center gap-2.5 text-sm pointer-coarse:min-h-11">
              <input type="checkbox" checked={certificate} onChange={(event) => setCertificate(event.target.checked)} className="size-4 accent-primary" />
              {t('training.form.certificate')}
            </label>
          )}
          <FormAlert id={`${id}-error`} message={save.isError ? trainingErrorMessage(save.error) : null} />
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
