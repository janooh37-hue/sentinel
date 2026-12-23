import { useQueries } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { api } from '@/lib/api'
import { LeavePaperPreview } from './LeavePaperPreview'

/** The papers of the leaves covering one calendar day, each read through its own authorized record. */
export function LeaveDayPapers({ leaveIds }: { leaveIds: readonly number[] }): React.JSX.Element {
  const { t } = useTranslation()
  const section = useRef<HTMLElement>(null)
  const leaves = useQueries({
    queries: leaveIds.map((id) => ({ queryKey: ['leave', id] as const, queryFn: () => api.getLeave(id), retry: false })),
  })
  const ready = leaves.every((leave) => !leave.isPending)
  // The calendar fills the screen on a phone; bring the paper the tap asked for into view.
  useEffect(() => {
    if (ready) section.current?.scrollIntoView({ block: 'nearest' })
  }, [ready])
  return (
    <section ref={section} aria-label={t('attendance.tab.leavePaper')} className="grid min-w-0 gap-3" data-print-hide>
      {leaves.map((leave, index) => leave.data ? <LeavePaperPreview key={leaveIds[index]} leave={leave.data} /> : (
        <p key={leaveIds[index]} role={leave.isError ? 'alert' : 'status'} className="rounded-2xl border border-hairline bg-surface px-4 py-3 text-sm">
          {t(leave.isError ? 'attendance.tab.leavePaperError' : 'common.loading')}
        </p>
      ))}
    </section>
  )
}
