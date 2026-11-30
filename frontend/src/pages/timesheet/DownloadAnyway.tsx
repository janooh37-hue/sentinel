import type { RefObject } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { cn } from '@/lib/utils'

interface DownloadAnywayButtonProps {
  onClick: (trigger: HTMLButtonElement) => void
  className?: string
}

export function DownloadAnywayButton({ onClick, className }: DownloadAnywayButtonProps): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={(event) => onClick(event.currentTarget)}
      className={cn(
        'min-h-[44px] shrink-0 rounded-full border border-border-strong bg-surface font-semibold text-accent transition-colors hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0',
        className,
      )}
    >
      {t('timesheet.downloadAnyway')}
    </button>
  )
}

interface DownloadAnywayDialogProps {
  blockingCount: number | null
  onClose: () => void
  onConfirm: () => void
  returnFocusRef: RefObject<HTMLButtonElement | null>
}

export function DownloadAnywayDialog({
  blockingCount,
  onClose,
  onConfirm,
  returnFocusRef,
}: DownloadAnywayDialogProps): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <ConfirmDialog
      open={blockingCount !== null}
      onOpenChange={(open) => { if (!open) onClose() }}
      returnFocusRef={returnFocusRef}
      title={t('timesheet.downloadAnywayTitle')}
      description={(
        <>
          <p>{t('timesheet.downloadAnywayIssues', { count: blockingCount ?? 0 })}</p>
          <p>{t('timesheet.downloadAnywayDraftNote')}</p>
        </>
      )}
      confirmLabel={t('timesheet.downloadAnywayConfirm')}
      onConfirm={onConfirm}
    />
  )
}
