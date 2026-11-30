import { useId, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { saveCheckFix } from './saveCheckFix'

interface Props {
  suggested: number
  postCount: number
  rowCount: number
  leaveDays?: number | null
  onSetPostCount: (postCount: number) => Promise<unknown>
  className: string
}

const NUMERALS = { num: <span dir="ltr" className="[unicode-bidi:isolate]" /> }

export function PostCountFix({ suggested, postCount, rowCount, leaveDays, onSetPostCount, className }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const description = useId()
  const [pending, setPending] = useState(false)
  const firstRow = suggested + 1
  const lastRow = Math.min(postCount, rowCount)
  const rows = firstRow === lastRow ? String(firstRow) : `${firstRow}–${lastRow}`

  const apply = async (trigger: HTMLButtonElement): Promise<void> => {
    if (pending) return
    setPending(true)
    try {
      await saveCheckFix(trigger, () => onSetPostCount(suggested))
    } catch {
      // The period mutation reports the refusal; the check remains available.
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="flex w-full min-w-0 flex-col items-start gap-1">
      <button
        type="button"
        aria-busy={pending}
        aria-disabled={pending}
        aria-describedby={description}
        className={className}
        onClick={(event) => { void apply(event.currentTarget) }}
      >
        {pending ? t('common.saving') : (
          <Trans t={t} i18nKey="timesheet.fix.setPostCount" values={{ count: suggested }} components={NUMERALS} />
        )}
      </button>
      <p id={description} className="text-muted-foreground">
        <Trans
          t={t}
          i18nKey="timesheet.fix.moveRows"
          count={lastRow - suggested}
          values={{ rows }}
          components={NUMERALS}
        />
        {' '}
        {leaveDays == null ? t('timesheet.fix.postCountLeaveUnknown') : (
          <Trans t={t} i18nKey="timesheet.fix.postCountLeave" count={leaveDays} components={NUMERALS} />
        )}
      </p>
    </div>
  )
}
