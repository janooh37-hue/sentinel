/**
 * ScanSlot — the upload place of one row's ID card or vehicle licence. It always says
 * where the scan stands: missing, being read, attached, or attached but not readable.
 */
import { useTranslation } from 'react-i18next'
import { FileCheck2, FileWarning, Loader2, ScanLine } from 'lucide-react'

import { cn } from '@/lib/utils'
import type { ScanState } from './rosterRows'

/** Covers its label, so a tap anywhere opens the picker and focus shows on the label. */
export const scanInputCls = 'absolute inset-0 cursor-pointer opacity-0'

export function ScanSlot({
  file,
  attached = false,
  state,
  document,
  action,
  needed,
  onFile,
}: {
  file: File | null
  /** The permit already has this scan. */
  attached?: boolean
  state: ScanState
  /** Short noun: "UAE ID", "Licence". */
  document: string
  /** What the picker does: "Scan ID". */
  action: string
  /** False for a blank row, which has nothing to attach yet. */
  needed: boolean
  onFile: (file: File) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const status = state === 'reading'
    ? { icon: Loader2, tone: 'text-muted-foreground', text: t('permits.scan.reading') }
    : !file && !attached
      ? needed
        ? { icon: FileWarning, tone: 'text-warning', text: t('permits.scan.missing', { document }) }
        : null
      : state === 'partial' || state === 'failed'
        ? { icon: FileWarning, tone: 'text-warning', text: t(`permits.scan.${state}`, { document }) }
        : { icon: FileCheck2, tone: 'text-success', text: t(file && state === 'read' ? 'permits.scan.read' : 'permits.scan.attached', { document }) }
  const Icon = status?.icon

  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
      <label
        className={cn(
          'relative inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 font-medium focus-within:ring-2 focus-within:ring-ring md:min-h-8',
          file || attached ? 'border-border text-muted-foreground hover:text-foreground' : 'border-dashed border-border-strong text-foreground hover:bg-surface-tinted',
        )}
      >
        <ScanLine className="h-3.5 w-3.5" aria-hidden />
        {file || attached ? t('permits.paper.replace') : action}
        <input
          type="file"
          accept="image/*,application/pdf"
          aria-label={action}
          className={scanInputCls}
          onChange={(e) => {
            const picked = e.target.files?.[0]
            if (picked) onFile(picked)
            e.target.value = ''
          }}
        />
      </label>
      <span role="status" className={cn('inline-flex min-w-0 items-center gap-1.5', status?.tone)}>
        {Icon && <Icon className={cn('h-3.5 w-3.5 shrink-0', state === 'reading' && 'animate-spin motion-reduce:animate-none')} aria-hidden />}
        {status?.text}
      </span>
    </div>
  )
}
