/**
 * "Help & feedback": the Submitter's entry point, in the account menu (desktop
 * and phone) and the phone nav drawer, for every signed-in user including both
 * scoped shells. A disclosure that offers the three Feedback form kinds and My
 * feedback, with a dot while a submission has an unread Reply or status change.
 */
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { ChevronDown, CircleAlert, CircleHelp, LifeBuoy, Lightbulb, MessagesSquare, Search } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

import type { FeedbackKind } from '@/lib/feedback'
import { cn } from '@/lib/utils'

import { openFeedbackForm } from './feedbackFormStore'
import { useFeedbackUnread } from './useFeedbackUnread'

const FORM_ENTRIES: readonly { kind: FeedbackKind; labelKey: string; Icon: LucideIcon }[] = [
  { kind: 'problem', labelKey: 'feedback.entry.problem', Icon: CircleAlert },
  { kind: 'improvement', labelKey: 'feedback.entry.improvement', Icon: Lightbulb },
  { kind: 'help_question', labelKey: 'feedback.entry.helpQuestion', Icon: CircleHelp },
]

const ROW = {
  menu: 'flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-start text-[0.9em] text-foreground transition-colors motion-reduce:transition-none hover:bg-surface-tinted',
  drawer:
    'flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2.5 text-start text-[0.95em] font-medium text-foreground transition-colors hover:bg-surface-tinted hover:text-primary @max-[200px]:gap-2 @max-[200px]:px-2',
} as const
const ICON = {
  menu: 'h-4 w-4 shrink-0 text-muted-foreground',
  drawer: 'h-4.5 w-4.5 shrink-0',
} as const

/** The unread dot, with its meaning for screen readers. */
export function FeedbackUnreadDot(): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <>
      <span aria-hidden data-feedback-unread className="h-2 w-2 shrink-0 rounded-full bg-accent" />
      <span className="sr-only">{t('feedback.entry.unread')}</span>
    </>
  )
}

export function FeedbackEntry({
  variant,
  onDone,
}: {
  variant: keyof typeof ROW
  /** Closes the surrounding menu before the form opens or the page changes. */
  onDone: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const unread = useFeedbackUnread()
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const subRow = cn(ROW[variant], variant === 'menu' ? 'ps-10' : 'ps-10 @max-[200px]:ps-6')

  return (
    <div data-feedback-entry>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded((value) => !value)}
        className={ROW[variant]}
      >
        <LifeBuoy className={ICON[variant]} strokeWidth={1.7} aria-hidden />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t('feedback.entry.title')}</span>
        {unread && <FeedbackUnreadDot />}
        <ChevronDown
          className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none', expanded && 'rotate-180')}
          strokeWidth={1.7}
          aria-hidden
        />
      </button>
      {expanded && (
        <ul id={listId} className="flex flex-col">
          <li>
            <button
              type="button"
              className={subRow}
              onClick={() => {
                onDone()
                navigate('/feedback/faq')
              }}
            >
              <Search className={ICON[variant]} strokeWidth={1.7} aria-hidden />
              <span className="min-w-0 [overflow-wrap:anywhere]">{t('feedback.faq.title')}</span>
            </button>
          </li>
          {FORM_ENTRIES.map(({ kind, labelKey, Icon }) => (
            <li key={kind}>
              <button
                type="button"
                className={subRow}
                onClick={() => {
                  onDone()
                  openFeedbackForm(kind)
                }}
              >
                <Icon className={ICON[variant]} strokeWidth={1.7} aria-hidden />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t(labelKey)}</span>
              </button>
            </li>
          ))}
          <li>
            <button
              type="button"
              className={subRow}
              onClick={() => {
                onDone()
                navigate('/feedback')
              }}
            >
              <MessagesSquare className={ICON[variant]} strokeWidth={1.7} aria-hidden />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t('feedback.entry.mine')}</span>
              {unread && <FeedbackUnreadDot />}
            </button>
          </li>
        </ul>
      )}
    </div>
  )
}
