import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { cn } from '@/lib/utils'

import type { TimesheetDownloadHandler } from './useTimesheet'

interface DownloadAnywayProps {
  blockingCount: number
  onDownload: TimesheetDownloadHandler
  className?: string
}

export function DownloadAnyway({ blockingCount, onDownload, className }: DownloadAnywayProps): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={cn(
          'min-h-[44px] shrink-0 rounded-full border border-border-strong bg-surface font-semibold text-accent transition-colors hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0',
          className,
        )}
      >
        {t('timesheet.downloadAnyway')}
      </button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        returnFocusRef={triggerRef}
        title={t('timesheet.downloadAnywayTitle')}
        description={(
          <>
            <p>{t('timesheet.downloadAnywayIssues', { count: blockingCount })}</p>
            <p>{t('timesheet.downloadAnywayDraftNote')}</p>
          </>
        )}
        confirmLabel={t('timesheet.downloadAnywayConfirm')}
        onConfirm={() => onDownload('statistics', { force: true })}
      />
    </>
  )
}
