import { useRef, type ReactNode } from 'react'
import { AlertCircle, Loader2, Maximize, Minus, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import type { PreviewFailure } from './previewFormats'

export const previewToolClass = 'inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-sm font-medium text-muted-foreground hover:bg-surface-tinted hover:text-foreground disabled:opacity-40 pointer-coarse:min-h-11 pointer-coarse:min-w-11 [&>svg]:size-4'
export const previewBarClass = 'flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-hairline bg-surface px-2 py-1.5 sm:px-3'

export function PreviewPending(): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="grid h-full min-h-24 flex-1 place-items-center text-sm text-muted-foreground" role="status">
      <span className="flex items-center gap-2">
        <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />
        {t('ledger.viewer.loading')}
      </span>
    </div>
  )
}

export function PreviewNotice({ reason, onRetry }: { reason: PreviewFailure; onRetry?: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="flex h-full min-h-24 flex-1 flex-col items-center justify-center gap-3 px-5 py-8 text-center">
      <AlertCircle className="size-5 text-muted-foreground" aria-hidden />
      <p className="max-w-sm text-sm text-muted-foreground" role="status">{t(`ledger.viewer.error.${reason}`)}</p>
      {onRetry && <Button type="button" variant="outline" size="sm" onClick={() => onRetry()}>{t('common.retry')}</Button>}
    </div>
  )
}

export function PasswordPrompt({ invalid, onUnlock }: { invalid?: boolean; onUnlock: (password: string) => void }): React.JSX.Element {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  function unlock(): void {
    const field = input.current
    if (!field?.value) return
    const password = field.value
    field.value = ''
    onUnlock(password)
  }
  return (
    <div className="grid h-full min-h-24 flex-1 place-items-center overflow-auto px-4 py-6">
      {/* Preview can be inline inside the application's compose form. */}
      <div className="w-full max-w-xs space-y-3 text-start">
        <p className="text-sm text-muted-foreground" role="status">
          {t(invalid ? 'ledger.viewer.passwordIncorrect' : 'ledger.viewer.error.locked')}
        </p>
        <label className="block space-y-1 text-sm font-medium">
          <span>{t('ledger.viewer.password')}</span>
          <input
            ref={input}
            autoComplete="off"
            autoFocus
            type="password"
            maxLength={255}
            className="block h-11 w-full rounded-md border border-border bg-surface px-3 text-base"
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              event.stopPropagation()
              unlock()
            }}
          />
        </label>
        <Button type="button" size="sm" onClick={unlock}>{t('ledger.viewer.unlock')}</Button>
      </div>
    </div>
  )
}

export function ZoomTools({ zoom, onZoom, onFit, children }: {
  zoom: number
  onZoom: (zoom: number) => void
  onFit: () => void
  children?: ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="flex shrink-0 items-center gap-1">
      <button type="button" className={previewToolClass} aria-label={t('ledger.viewer.zoomOut')} title={t('ledger.viewer.zoomOut')} disabled={zoom <= .25} onClick={() => onZoom(Math.max(.25, Math.round((zoom - .25) * 100) / 100))}><Minus aria-hidden /></button>
      <bdi className="min-w-10 text-center text-xs tabular-nums text-muted-foreground" dir="ltr">{Math.round(zoom * 100)}%</bdi>
      <button type="button" className={previewToolClass} aria-label={t('ledger.viewer.zoomIn')} title={t('ledger.viewer.zoomIn')} disabled={zoom >= 4} onClick={() => onZoom(Math.min(4, Math.round((zoom + .25) * 100) / 100))}><Plus aria-hidden /></button>
      <button type="button" className={cn(previewToolClass, 'ms-1')} onClick={onFit} title={t('ledger.viewer.fit')} aria-label={t('ledger.viewer.fit')}><Maximize aria-hidden /><span className="hidden sm:inline">{t('ledger.viewer.fit')}</span></button>
      {children}
    </div>
  )
}
