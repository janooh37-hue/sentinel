/**
 * RecordMoreSheet — the phone "More" bottom sheet behind the record dock.
 *
 * Consumes the shared `buildRecordMenu` descriptors (Inbox / Open / Document /
 * Editing / Administration, Delete last) and renders them with its own
 * touch-sized `Row` chrome (≥52px rows, inline reason text when blocked).
 */
import * as Dialog from '@radix-ui/react-dialog'
import { Loader2, X } from 'lucide-react'
import { Fragment, useId } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'

import { interceptPwaFileClick } from '@/lib/pwaFileTransfer'
import { cn } from '@/lib/utils'
import { useInboxActions } from '@/components/books/useInboxActions'
import { useReplyActions } from '@/components/books/useReplyActions'
import { buildRecordMenu, type RecordMenuItem } from '../recordMenu'
import type { NextStep } from '../recordNextStep'
import { useRecordPrint } from '../useRecordPrintMode'
import type { RecordPieceProps } from './recordActions'

function Row({ item, close }: { item: RecordMenuItem; close: () => void }): React.JSX.Element {
  const reasonId = useId()
  const blocked = Boolean(item.reason) || Boolean(item.pending)
  const danger = item.variant === 'danger'
  const subtitle = item.reason ?? item.hint ?? item.sub
  const body = (
    <>
      <span className={cn('mt-0.5', item.reason ? 'text-muted-foreground' : danger ? 'text-accent' : 'text-muted-foreground')}>
        {item.pending ? (
          <Loader2 className="h-5 w-5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        ) : (
          item.icon
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className={cn('block text-[0.95em] font-medium leading-snug', danger && !item.reason && 'text-accent', item.reason && 'text-muted-foreground')}>
          {item.label}
        </span>
        {subtitle ? (
          <span
            id={reasonId}
            className={cn('mt-0.5 block text-[0.78em] leading-snug', item.reason ? 'text-foreground/70' : 'text-muted-foreground')}
          >
            {subtitle}
          </span>
        ) : null}
      </span>
    </>
  )
  const className = cn(
    'flex min-h-[52px] w-full items-start gap-3 rounded-xl px-3 py-3 text-start transition-colors motion-reduce:transition-none',
    'hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
    blocked && 'cursor-not-allowed',
  )

  if (item.href && !blocked) {
    const href = item.href
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        data-testid={item.testId}
        aria-describedby={subtitle ? reasonId : undefined}
        onClick={(e) => {
          interceptPwaFileClick(e, href, item.downloadName)
          close()
        }}
        className={className}
      >
        {body}
      </a>
    )
  }
  return (
    <button
      type="button"
      data-testid={item.testId}
      aria-disabled={blocked || undefined}
      aria-busy={item.pending || undefined}
      aria-describedby={subtitle ? reasonId : undefined}
      onClick={() => {
        if (blocked) return
        close()
        item.onSelect?.()
      }}
      className={className}
    >
      {body}
    </button>
  )
}

export interface RecordMoreSheetProps extends RecordPieceProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  nextStep: NextStep
}

export function RecordMoreSheet({
  book,
  caps,
  view,
  actions,
  nextStep,
  open,
  onOpenChange,
}: RecordMoreSheetProps): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const print = useRecordPrint()
  const reply = useReplyActions(book, actions.openOverlay)
  const inboxActions = useInboxActions(book)
  if (!book) return null

  const {
    has,
    isScopedRole,
    canEdit,
    canMark,
    canMutateCurrent,
    canOverrideState,
    canManageRevisionAccess,
    canManageIncludedPapers,
    canManageSignedPaper,
    showSendForApproval,
  } = caps
  const {
    bookId,
    current,
    recordHasPapers,
    emailingRecord,
    wordReopenTrigger,
    adjustSigTrigger,
    armed,
  } = view
  const {
    openOverlay,
    emailViaOutlook,
    setUnfileOpen,
    pickSignedFile,
    pickReplacementFile,
    setArmedFor,
  } = actions
  const close = (): void => onOpenChange(false)
  const reasonOf = (key: string | undefined): string | undefined =>
    key ? t(key, { action: t('books.stateOverride.trigger') }) : undefined

  const rebuildOffered =
    nextStep.primary === 'rebuildVehicleLetter' || nextStep.secondary.includes('rebuildVehicleLetter')
  const sendForApprovalAlreadyShown =
    nextStep.primary === 'sendForApproval' || nextStep.secondary.includes('sendForApproval')

  const groups = buildRecordMenu({
    surface: 'sheet',
    book,
    t,
    language: i18n.language,
    navigate,
    has,
    isScopedRole,
    canEdit,
    canMutateCurrent,
    canOverrideState,
    canManageRevisionAccess,
    creatorG: book.created_by_g,
    canManageIncludedPapers,
    canManageSignedPaper,
    signedPdfUrl: current?.signed_pdf_url,
    canReroute: nextStep.overflow.includes('reroute') || nextStep.secondary.includes('reroute'),
    canScanSigned: caps.showFileSigned && nextStep.primary !== 'scanSigned',
    scanBusy: view.scanBusy,
    showSendForApproval,
    sendForApprovalAlreadyShown,
    wordReopenTrigger,
    wordReopenVersionNo: current?.version_no,
    adjustSigTrigger,
    markUp: nextStep.decide && canMark
      ? { armed, onSelect: () => setArmedFor(armed ? null : bookId) }
      : undefined,
    forwardToBranch: nextStep.decide && book.can_forward_to_branch
      ? { pending: view.busy, onSelect: () => openOverlay('forward-to-branch') }
      : undefined,
    rebuildVehicleLetter: rebuildOffered && book.can_rebuild_vehicle_letter === true
      ? { pending: view.rebuildBusy, onSelect: actions.rebuildVehicleLetter }
      : undefined,
    emailViaOutlook: {
      run: emailViaOutlook,
      pending: emailingRecord,
      disabledReason: recordHasPapers ? undefined : reasonOf(nextStep.disabled?.email ?? 'books.reason.emailNoDoc'),
    },
    inboxActions,
    replyActions: reply.actions,
    onPrint: print,
    onAddToPdf: () => openOverlay('papers'),
    onSend: () => openOverlay('send'),
    onTrackDelivery: () => openOverlay('delivery'),
    onLink: () => openOverlay('link'),
    onViewLinked: () => openOverlay('thread'),
    onFileInFolder: () => openOverlay('folder'),
    onChangeLevel: () => openOverlay('level'),
    onSendForApproval: isScopedRole ? () => actions.submitReport(book.id) : () => openOverlay('submit'),
    onReroute: () => openOverlay('submit'),
    onScanSigned: pickSignedFile,
    onReplaceSigned: pickReplacementFile,
    onOverrideState: () => openOverlay('override'),
    onRevisionAccess: () => openOverlay('revision-access'),
    onUnfileSigned: () => setUnfileOpen(true),
    onDelete: actions.requestDelete,
  }).filter((g) => g.items.length > 0)

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          data-print-hide
          className={cn(
            'fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px]',
            'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:duration-300',
            'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:duration-200',
            'motion-reduce:animate-none',
          )}
        />
        <Dialog.Content
          data-print-hide
          dir={view.isAr ? 'rtl' : 'ltr'}
          aria-describedby={undefined}
          className={cn(
            // `.bottom-sheet` carries the motion (index.css), reduced-motion guarded there.
            'bottom-sheet fixed inset-x-0 bottom-0 z-50 flex max-h-[82dvh] flex-col rounded-t-[22px] bg-surface shadow-2xl',
            'focus-visible:outline-none',
            'md:inset-auto md:left-1/2 md:top-1/2 md:max-h-[88dvh] md:w-full md:max-w-md md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-2xl',
          )}
        >
          <span aria-hidden className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-hairline md:hidden" />
          <header className="flex items-center gap-2.5 border-b border-hairline px-4 pb-3 pt-2">
            <Dialog.Title className="sr-only">{t('books.record.more')}</Dialog.Title>
            <bdi dir="ltr" className="font-mono text-[0.82em] font-semibold tabular-nums text-primary">
              {book.ref_number}
            </bdi>
            <span aria-hidden className="min-w-0 flex-1" />
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label={t('common.close')}
                className="flex h-11 w-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
              >
                <X className="h-4 w-4" strokeWidth={2} aria-hidden="true" />
              </button>
            </Dialog.Close>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-[max(1.5rem,var(--safe-bottom))] pt-1">
            {groups.map((g, i) => (
              <section key={g.id} aria-label={g.label ?? g.inboxHeader?.from} className={cn(i > 0 && 'mt-1 border-t border-hairline pt-1')}>
                {g.inboxHeader ? (
                  <div className="px-3 pb-1.5 pt-2.5 text-[0.78em] leading-snug">
                    <p className="font-semibold text-foreground">{g.inboxHeader.from}</p>
                    <p className="text-muted-foreground">{g.inboxHeader.purpose}</p>
                    {g.inboxHeader.note ? (
                      <p className="mt-1 line-clamp-3 whitespace-pre-line text-foreground" dir="auto">
                        {g.inboxHeader.note}
                      </p>
                    ) : null}
                  </div>
                ) : g.label ? (
                  <h2 className="px-3 pb-1 pt-2.5 text-[0.62em] font-bold uppercase tracking-[0.1em] rtl:tracking-normal text-muted-foreground">
                    {g.label}
                  </h2>
                ) : null}
                {g.items.map((item, itemIdx) => (
                  <Fragment key={item.key}>
                    {item.sepBefore && itemIdx > 0 ? <div className="my-1 h-px bg-hairline" /> : null}
                    <Row item={item} close={close} />
                  </Fragment>
                ))}
              </section>
            ))}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
