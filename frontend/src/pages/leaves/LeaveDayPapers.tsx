import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { api } from '@/lib/api'
import { LeavePaperPreview } from './LeavePaperPreview'
import { useLeaveSnapshot } from './useLeaveSnapshot'

/** The papers of the leaves covering one calendar day, each read through its own authorized record. */
export function LeaveDayPapers({ leaveIds }: { leaveIds: readonly number[] }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <section aria-label={t('attendance.tab.leavePaper')} className="grid min-w-0 gap-3" data-print-hide>
      {leaveIds.map((id, index) => <LeaveDayPaper key={id} leaveId={id} reveal={index === 0} />)}
    </section>
  )
}

function LeaveDayPaper({ leaveId, reveal }: { leaveId: number; reveal: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const { data, isPending, isError } = useLeaveSnapshot(['leave', leaveId], () => api.getLeave(leaveId), 'fresh')
  const paper = useRef<HTMLDivElement>(null)
  // The calendar fills the screen on a phone; bring the paper the tap asked for into view.
  useEffect(() => {
    if (reveal && !isPending) paper.current?.scrollIntoView({ block: 'nearest' })
  }, [reveal, isPending])
  return (
    <div ref={paper} className="min-w-0">
      {data ? <LeavePaperPreview leave={data} /> : (
        <p role={isError ? 'alert' : 'status'} className="rounded-2xl border border-hairline bg-surface px-4 py-3 text-sm">
          {t(isError ? 'attendance.tab.leavePaperError' : 'common.loading')}
        </p>
      )}
    </div>
  )
}
