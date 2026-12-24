/** Every course on this employee's file, National Service included. */
import { useQuery } from '@tanstack/react-query'
import { Award, GraduationCap, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { DocumentViewerDialog } from '@/components/ui/document-viewer-dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { accessLost, certificateItem, courseName, employeeTrainingQuery, TRAINING_MANAGE_CAP, TRAINING_PATH, trainingErrorMessage, trainingHref } from '@/lib/training'
import { useUrlOverlay } from '@/lib/urlState'
import { useCapabilities } from '@/lib/useCapabilities'
import { useCourseDates } from '@/pages/training/trainingFormat'

export function TrainingTab({ employeeId }: { employeeId: string }): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const format = useCourseDates()
  const query = useQuery(employeeTrainingQuery(employeeId))
  // In the URL, so Back on a phone closes the certificate and stays on the file.
  const viewer = useUrlOverlay('certificate')
  const rows = accessLost(query.error) ? undefined : query.data
  const certificate = rows?.find((item) => item.enrolment?.has_certificate && String(item.enrolment.id) === viewer.value)?.enrolment
  return (
    <div className="flex flex-col gap-3">
      {has(TRAINING_MANAGE_CAP) && (
        <Link to={`${TRAINING_PATH}?${new URLSearchParams({ action: 'new', employee_id: employeeId })}`} className={buttonVariants({ variant: 'secondary', className: 'self-end' })}>
          <Plus className="size-4" aria-hidden />{t('training.new')}
        </Link>
      )}
      <div className="overflow-hidden rounded-2xl border border-hairline bg-surface">
        {query.isPending ? (
          <p role="status" className="py-12 text-center text-sm text-muted-foreground">{t('common.loading')}</p>
        ) : !rows ? (
          <EmptyState icon={GraduationCap} message={query.error ? trainingErrorMessage(query.error) : t('common.loadError')} actionLabel={t('common.retry')} onAction={() => void query.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState icon={GraduationCap} message={t('training.emptyEmployee')} />
        ) : (
          <ul className="divide-y divide-hairline">
            {rows.map((item) => {
              const kind = t(`training.kind.${item.kind}`)
              const title = item.name ? courseName(t, item.name) : kind
              const row = item.enrolment
              return (
                <li key={item.course_id ?? `leave-${item.leave_id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
                  <span className="min-w-0 flex-1 basis-48">
                    <Link to={trainingHref(item)} className="block truncate text-sm font-semibold hover:underline"><bdi>{title}</bdi></Link>
                    <span className="text-xs text-muted-foreground">{title !== kind && `${kind} · `}{format.range(item.start_date, item.end_date)}</span>
                  </span>
                  {row?.missed_all ? <span className="text-sm font-medium text-destructive-text">{t('training.attendance.missedAll')}</span>
                    : row && row.missed_days.length > 0 && <span className="text-sm font-medium text-destructive-text">{t('training.attendance.missedCount', { count: row.missed_days.length })}</span>}
                  {row?.returned_on && <span className="text-sm text-muted-foreground">{t('training.attendance.returned', { date: format.day(row.returned_on) })}</span>}
                  {row?.passed && <span className="inline-flex items-center gap-1 text-sm font-medium text-success"><Award className="size-4" aria-hidden />{t('training.passed')}</span>}
                  {row?.has_certificate
                    ? <Button variant="link" size="sm" className="px-0" onClick={() => viewer.open(String(row.id))}>{t('training.certificate.view')}</Button>
                    : item.waiting && <span className="text-sm text-warning">{t('training.waiting')}</span>}
                </li>
              )
            })}
          </ul>
        )}
      </div>
      {certificate && <DocumentViewerDialog items={[certificateItem(certificate)]} onClose={viewer.close} />}
    </div>
  )
}
