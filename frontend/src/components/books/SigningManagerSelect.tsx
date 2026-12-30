import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useSigningManagers } from './useSigningManagers'

interface Props {
  label: string
  value: number | null
  onChange: (managerId: number | null) => void
  disabled?: boolean
  /** Shown while the choice has no login account, so no one would receive the letter. */
  unroutableHint?: string
  className?: string
}

/** The one signing-manager list used where a letter is issued, renewed or sent. */
export function SigningManagerSelect({
  label,
  value,
  onChange,
  disabled,
  unroutableHint,
  className,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { managers, canRoute, failed, retrying, retry } = useSigningManagers()
  const isAr = i18n.language.startsWith('ar')
  return (
    <div className="flex flex-col gap-1.5">
      <label className="flex flex-col gap-1.5">
        <span className="text-xs text-muted-foreground">{label}</span>
        <select
          className={cn(
            'h-11 w-full min-w-0 rounded-md border border-input bg-surface px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 md:h-9',
            className,
          )}
          value={managers.some((manager) => manager.id === value) ? String(value) : ''}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value ? Number(event.target.value) : null)}
        >
          <option value="">—</option>
          {managers.map((manager) => (
            <option key={manager.id} value={manager.id}>
              {(isAr ? manager.name_ar || manager.name_en : manager.name_en || manager.name_ar) ??
                manager.title ??
                String(manager.id)}
            </option>
          ))}
        </select>
      </label>
      {failed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
          {t('application.pickerLoadError')}
          <Button type="button" variant="outline" size="sm" className="max-md:min-h-11" disabled={retrying} onClick={retry}>
            {t('common.retry')}
          </Button>
        </div>
      ) : (
        unroutableHint && !canRoute(value) && <p className="text-xs text-warning">{unroutableHint}</p>
      )}
    </div>
  )
}
