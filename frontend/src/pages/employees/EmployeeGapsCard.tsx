/**
 * Warning card listing missing employee fields (profile completeness gaps).
 *
 * Renders nothing when the employee has no missing fields.
 * Each field row calls onFix(fieldKey); the "Complete now" footer calls onFix().
 */

import { useTranslation } from 'react-i18next'

interface CompletenessShape {
  filled: number
  tracked: number
}

interface Props {
  missing: string[]
  completeness: CompletenessShape
  onFix: (field?: string) => void
}

export function EmployeeGapsCard({ missing, completeness, onFix }: Props): React.JSX.Element | null {
  const { t } = useTranslation()

  if (missing.length === 0) return null

  return (
    <div className="rounded-lg border border-hairline bg-surface p-4 text-foreground">
      <div className="mb-1 text-sm font-semibold text-warning">
        {t('employee.gaps.title', {
          count: missing.length,
          filled: completeness.filled,
          tracked: completeness.tracked,
        })}
      </div>
      <p className="mb-3 text-[0.78em] text-muted-foreground">{t('employee.gaps.hint')}</p>
      <ul className="divide-y divide-hairline">
        {missing.map((f) => (
          <li key={f}>
            <button
              type="button"
              onClick={() => onFix(f)}
              className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-start text-sm hover:bg-surface-tinted pointer-coarse:min-h-11"
            >
              <span>{t(`employee.field.${f}`)}</span>
              <span className="font-semibold text-primary-text">
                {t('employee.gaps.add')}
              </span>
            </button>
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => onFix()}
        className="mt-3 w-full rounded-md bg-surface-tinted px-3 py-2 text-sm font-semibold text-primary-text hover:underline pointer-coarse:min-h-11"
      >
        {t('employee.gaps.fixAll')}
      </button>
    </div>
  )
}
