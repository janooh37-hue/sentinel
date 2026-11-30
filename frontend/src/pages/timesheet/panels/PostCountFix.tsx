import { useId, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

interface Props {
  suggested: number
  postCount: number
  leaveDays?: number | null
  onSetPostCount: (postCount: number) => Promise<unknown>
  className: string
}

const NUMERALS = { num: <span dir="ltr" className="[unicode-bidi:isolate]" /> }

export function PostCountFix({ suggested, postCount, leaveDays, onSetPostCount, className }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const description = useId()
  const [pending, setPending] = useState(false)
  const firstRow = suggested + 1
  const oneRow = firstRow === postCount
  const rows = oneRow ? String(firstRow) : `${firstRow}–${postCount}`

  const apply = async (): Promise<void> => {
    if (pending) return
    setPending(true)
    try {
      await onSetPostCount(suggested)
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
        onClick={() => { void apply() }}
      >
        {pending ? t('common.saving') : (
          <Trans t={t} i18nKey="timesheet.fix.setPostCount" values={{ count: suggested }} components={NUMERALS} />
        )}
      </button>
      <p id={description} className="text-muted-foreground">
        <Trans
          t={t}
          i18nKey="timesheet.fix.moveRows"
          count={postCount - suggested}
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
