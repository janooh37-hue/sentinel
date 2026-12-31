import { CheckCheck, CornerUpLeft, Loader2, PenLine, Send, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Hint } from '@/components/ui/hint'
import { useIsMobile } from '@/lib/useIsMobile'
import { cn } from '@/lib/utils'

export type DecisionPending = 'sign' | 'return' | 'reject'

export interface RecordDecisionActionsProps {
  /** `bar`: parts of the signing run's one command bar, where signing is the biggest thing on it. */
  layout?: 'panel' | 'bar'
  busy: boolean
  /** The act whose request is in flight: that button swaps to its pending
   *  label ("Signing…" / "Returning…" / "Rejecting…") with a spinner. */
  pending?: DecisionPending | null
  /** A Report: the primary records the manager's review instead of signing. */
  review?: boolean
  canForwardToBranch?: boolean
  onForward?: () => void
  onReturn: () => void
  onReject: () => void
  onSign: () => void
  /** The pages are not on screen yet. */
  signDisabled?: boolean
  returnButtonRef?: React.Ref<HTMLButtonElement>
  rejectButtonRef?: React.Ref<HTMLButtonElement>
  signButtonRef?: React.Ref<HTMLButtonElement>
}

export function RecordDecisionActions({
  layout = 'panel',
  busy,
  pending = null,
  review = false,
  canForwardToBranch = false,
  onForward,
  onReturn,
  onReject,
  onSign,
  signDisabled = false,
  returnButtonRef,
  rejectButtonRef,
  signButtonRef,
}: RecordDecisionActionsProps): React.JSX.Element {
  const { t } = useTranslation()
  const phone = useIsMobile()
  const buttonClass =
    'flex min-h-[46px] min-w-0 items-center justify-center gap-1.5 rounded-lg border px-2 text-center text-[0.75em] font-semibold leading-tight transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50'
  const spinner = (
    <Loader2 className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
  )

  if (layout === 'bar') {
    const signLabel = t(canForwardToBranch ? 'books.fleetReporter.approveFinish' : review ? 'books.approval.markReviewed' : 'books.approval.signApprove')
    const base = 'inline-flex min-w-min items-center justify-center gap-2 rounded-xl font-semibold transition-[background-color,transform] active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50'
    const quiet = phone ? 'min-h-14 flex-1 flex-col gap-0.5 px-1 text-[0.76em]' : 'min-h-12 px-3.5 text-[0.88em]'
    const icon = 'h-[18px] w-[18px] shrink-0'
    return (
      <div className={cn(
        'flex min-w-0 flex-wrap items-center gap-1.5',
        // Hint wraps disabled Return. Its flex basis must include the button's two px-1 paddings.
        phone ? 'order-2 flex-1 [&>span]:min-w-min [&>span]:flex-[1_1_0.5rem]' : 'ms-auto',
      )}>
        {canForwardToBranch && onForward && (
          <button type="button" disabled={busy} onClick={onForward} className={cn(base, 'border border-hairline text-foreground hover:bg-surface-tinted', phone ? 'min-h-11 basis-full text-[0.8em]' : quiet)}>
            <Send className={icon} aria-hidden />
            {t('books.fleetReporter.forward')}
          </button>
        )}
        <Hint label={t('books.approval.return')} shortcut="R">
          <button
            ref={returnButtonRef}
            type="button"
            disabled={busy}
            aria-busy={pending === 'return' || undefined}
            aria-label={pending === 'return' ? undefined : t('books.approval.return')}
            onClick={onReturn}
            className={cn(base, quiet, 'text-warning hover:bg-warning/10')}
          >
            {pending === 'return' ? spinner : <CornerUpLeft className={icon} aria-hidden />}
            {t(pending === 'return' ? 'books.approval.returning' : 'books.approval.returnShort')}
          </button>
        </Hint>
        <button
          ref={rejectButtonRef}
          type="button"
          disabled={busy}
          aria-busy={pending === 'reject' || undefined}
          onClick={onReject}
          className={cn(base, quiet, 'text-accent hover:bg-accent/10')}
        >
          {pending === 'reject' ? spinner : <X className={icon} strokeWidth={2.4} aria-hidden />}
          {t(pending === 'reject' ? 'books.approval.rejecting' : 'books.approval.reject')}
        </button>
        {/* No tooltip wrapper: it would replace the button, and drop its focus, each time signing is enabled. */}
        <button
          ref={signButtonRef}
          type="button"
          aria-keyshortcuts="S"
          disabled={busy || signDisabled}
          aria-busy={pending === 'sign' || undefined}
          onClick={onSign}
          className={cn(base, 'bg-success font-bold text-background hover:bg-success/90', phone ? 'min-h-14 flex-[1.9] px-2 text-[0.88em] leading-tight' : 'min-h-12 min-w-[12.5rem] px-6 text-[1em]')}
        >
          {pending === 'sign' ? spinner : review ? <CheckCheck className="h-5 w-5 shrink-0" aria-hidden /> : <PenLine className="h-5 w-5 shrink-0" aria-hidden />}
          {pending === 'sign' ? t(review ? 'books.approval.markingReviewed' : 'books.approval.signing') : signLabel}
        </button>
      </div>
    )
  }

  return (
    <div className={`grid gap-2 ${canForwardToBranch ? 'grid-cols-2' : 'grid-cols-3'}`}>
      <button
        ref={returnButtonRef}
        type="button"
        disabled={busy}
        aria-busy={pending === 'return' ? true : undefined}
        onClick={onReturn}
        className={`${buttonClass} border-warning/40 bg-warning/10 text-warning hover:bg-warning/15`}
      >
        {pending === 'return' ? spinner : <CornerUpLeft className="h-4 w-4 shrink-0" aria-hidden />}
        <span>{pending === 'return' ? t('books.approval.returning') : t('books.approval.return')}</span>
      </button>
      <button
        ref={rejectButtonRef}
        type="button"
        disabled={busy}
        aria-busy={pending === 'reject' ? true : undefined}
        onClick={onReject}
        className={`${buttonClass} border-accent/40 bg-accent/10 text-accent hover:bg-accent/15`}
      >
        {pending === 'reject' ? spinner : <X className="h-4 w-4 shrink-0" strokeWidth={2.4} aria-hidden />}
        <span>{pending === 'reject' ? t('books.approval.rejecting') : t('books.approval.reject')}</span>
      </button>
      {canForwardToBranch && onForward && (
        <button
          type="button"
          disabled={busy}
          onClick={onForward}
          className={`${buttonClass} border-hairline bg-surface text-foreground hover:bg-surface-tinted`}
        >
          {t('books.fleetReporter.forward')}
        </button>
      )}
      <button
        ref={signButtonRef}
        type="button"
        disabled={busy || signDisabled}
        aria-busy={pending === 'sign' ? true : undefined}
        onClick={onSign}
        className={`${buttonClass} border-success bg-success text-background hover:bg-success/90`}
      >
        {pending === 'sign' ? spinner : review ? <CheckCheck className="h-4 w-4 shrink-0" aria-hidden /> : <PenLine className="h-4 w-4 shrink-0" aria-hidden />}
        <span>
          {pending === 'sign'
            ? t(review ? 'books.approval.markingReviewed' : 'books.approval.signing')
            : t(canForwardToBranch ? 'books.fleetReporter.approveFinish' : review ? 'books.approval.markReviewed' : 'books.approval.signApprove')}
        </span>
      </button>
    </div>
  )
}
