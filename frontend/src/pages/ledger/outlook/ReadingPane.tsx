/**
 * ReadingPane — the email reading view rendered into the ReadingPaneSlot seam
 * when an EMAIL entry is selected (Phase 5, Task 5).
 *
 * A thin composer over the leaf components extracted in Tasks 2–4: it fetches
 * the entry, marks it read on open, and lays out the prototype's reading pane —
 *
 *   ┌ rp-top ────────────────────────────────────────────────┐
 *   │ subject (large)            Reply · Reply All · Forward · ⋯│
 *   │                                          <date beneath>  │
 *   ├ rp-from ───────────────────────────────────────────────┤
 *   │ [avatar]  sender name + address                          │
 *   │           RecipientChips (all To/Cc/Bcc)                 │
 *   ├ attachments band (ABOVE the body) ─────────────────────┤
 *   ├ body (rendered as-sent, smartlinks preserved) ─────────┤
 *   └ thread (collapsed cards expand inline) ────────────────┘
 *
 * Prototype reference: `.rp-top` / `.rp-actions` / `.rp-from` / `.recips` /
 * `.attach` / `.rp-body` / `.thread` (docs/prototypes/ledger-outlook-redesign.html
 * lines 217–293, `renderMessage` 1101–1158). The pane follows the app
 * direction; only the body renders in its own source direction (EmailBody).
 *
 * Reply / Reply All / Forward are surfaced as callbacks (the shell opens the
 * Outlook handoff dialog with them). Smart-link clicks bubble via
 * `onNavigate` (employee → 'employees', book → 'books').
 */

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import {
  Reply as ReplyIcon,
  ReplyAll as ReplyAllIcon,
  Forward as ForwardIcon,
  Trash2 as TrashIcon,
  Clock as ClockIcon,
} from 'lucide-react'

import { api } from '@/lib/api'
import type { LedgerAttachmentMeta, LedgerEntryRead } from '@/lib/api'
import { useMarkReadOnOpen } from '@/lib/useMarkReadOnOpen'
import { RecipientChips } from '@/components/ledger/RecipientChips'
import { LedgerAttachments } from '@/components/ledger/LedgerAttachments'
import { EmailBody } from '@/components/ledger/EmailBody'
import { LedgerThread } from '@/components/ledger/LedgerThread'
import { StarButton } from '@/components/ledger/StarButton'
import { Button } from '@/components/ui/button'
import { OUTLOOK_PENDING_TAG } from './mailboxTypes'

/** Coarse page targets the shell's `onNavigate` seam understands. */
type NavPage = 'employees' | 'books'

interface ReadingPaneProps {
  entryId: number
  scope?: 'mine' | 'all'
  /** Reply / Reply All / Forward → open the existing compose (Task 8). */
  onReply?: (entry: LedgerEntryRead) => void
  onReplyAll?: (entry: LedgerEntryRead) => void
  onForward?: (entry: LedgerEntryRead) => void
  /** Delete this email (→ shell's deferred delete). */
  onDelete?: (entry: LedgerEntryRead) => void
  /** Smart-link navigation through the shell's coarse page seam. */
  onNavigate?: (page: NavPage, id?: string) => void
  /** Open a sibling thread entry. */
  onOpenEntry?: (id: number) => void
}

/** Split "Name <addr@x>" into display name + bare address for the sender row. */
function parseSender(counterparty: string): { name: string; address: string } {
  const m = counterparty.match(/^\s*(.*?)\s*<([^>]+)>\s*$/)
  if (m) return { name: m[1] || m[2], address: m[2] }
  return { name: counterparty, address: counterparty }
}

function senderInitial(name: string): string {
  const ch = name.replace(/[<>"']/g, '').trim().charAt(0)
  return ch ? ch.toUpperCase() : '?'
}

export function ReadingPane({
  entryId,
  scope,
  onReply,
  onReplyAll,
  onForward,
  onDelete,
  onNavigate,
  onOpenEntry,
}: ReadingPaneProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')

  const entryQuery = useQuery({
    queryKey: ['ledger-entry', entryId, scope],
    queryFn: () => api.getLedgerEntry(entryId, scope),
  })
  const entry = entryQuery.data

  // Fire-and-forget mark-read when opening an unread incoming email.
  useMarkReadOnOpen(entry)

  // Attachment cards — prefer the size-bearing `attachments` from GET /{id};
  // fall back to bare paths (size 0 → size label hidden) for robustness.
  const attachments: LedgerAttachmentMeta[] = useMemo(() => {
    if (!entry) return []
    if (entry.attachments && entry.attachments.length > 0) return entry.attachments
    return (entry.attachment_paths ?? []).map((p, i) => ({
      index: i,
      name: p.split('/').pop() ?? p,
      size: 0,
    }))
  }, [entry])

  if (entryQuery.isLoading) {
    return (
      <PaneShell ariaLabel={t('ledger.title')}>
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          {t('common.loading')}
        </div>
      </PaneShell>
    )
  }

  if (!entry) {
    return (
      <PaneShell ariaLabel={t('ledger.title')}>
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          {t('common.loadError')}
        </div>
      </PaneShell>
    )
  }

  const sender = parseSender(entry.counterparty)
  const isStarred = entry.tags.includes('starred')
  const formattedDate = new Date(entry.entry_date).toLocaleDateString(
    isAr ? 'ar-AE' : undefined,
    { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', numberingSystem: 'latn' },
  )

  return (
    <PaneShell ariaLabel={entry.subject || t('ledger.title')}>
      <div className="flex flex-1 flex-col overflow-y-auto">
        <div className="space-y-3 border-b border-hairline px-4 py-4 sm:px-6">
          <div className="min-w-0">
            <h1
              className="text-xl font-semibold leading-snug text-foreground [overflow-wrap:anywhere]"
              dir="auto"
            >
              {entry.subject}
            </h1>
            {/* Handed to Outlook, not yet confirmed by the Sent-folder sync. */}
            {entry.tags.includes(OUTLOOK_PENDING_TAG) && (
              <span className="mt-1.5 inline-flex items-center gap-1.5 rounded-md bg-warning-soft px-2 py-0.5 text-[0.72em] font-semibold text-warning">
                <ClockIcon className="h-3 w-3" strokeWidth={2.4} aria-hidden="true" />
                <span dir="auto">{t('ledger.outlook.handoff.pending')}</span>
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {onReply && (
                <Button size="sm" onClick={() => onReply(entry)}>
                  <ReplyIcon className="h-4 w-4 rtl:-scale-x-100" aria-hidden />{t('ledger.outlook.reply')}
                </Button>
              )}
              {onReplyAll && (
                <Button variant="outline" size="sm" onClick={() => onReplyAll(entry)}>
                  <ReplyAllIcon className="h-4 w-4 rtl:-scale-x-100" aria-hidden />{t('ledger.outlook.replyAll')}
                </Button>
              )}
              {onForward && (
                <Button variant="outline" size="sm" onClick={() => onForward(entry)}>
                  <ForwardIcon className="h-4 w-4 rtl:-scale-x-100" aria-hidden />{t('ledger.outlook.forward')}
                </Button>
              )}
              <StarButton entryId={entry.id} starred={isStarred} className="h-8 w-8 pointer-coarse:h-11 pointer-coarse:w-11" />
              {onDelete && (
                <button
                  type="button"
                  aria-label={t('ledger.outlook.delete', { defaultValue: 'Delete' })}
                  onClick={() => onDelete(entry)}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-destructive pointer-coarse:h-11 pointer-coarse:w-11"
                >
                  <TrashIcon className="h-[15px] w-[15px]" strokeWidth={2} />
                </button>
              )}
            </div>
            <bdi className="text-xs tabular-nums text-muted-foreground">{formattedDate}</bdi>
          </div>
        </div>

        {/* ── rp-from: avatar + sender + recipient chips ── */}
        <div className="flex items-start gap-3 px-6 py-4">
          <div className="grid h-9 w-9 flex-none place-items-center rounded-full bg-surface-tinted text-sm font-semibold text-foreground">
            {senderInitial(sender.name)}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-bold text-foreground" dir="auto">
              {sender.name}
            </div>
            <div className="font-mono text-xs text-muted-foreground" dir="ltr">
              {sender.address}
            </div>
            <RecipientChips entry={entry} />
          </div>
        </div>

        {/* ── attachments band — ABOVE the body ── */}
        {attachments.length > 0 && (
          <div className="border-t border-hairline bg-surface-raised px-2 py-2">
            <LedgerAttachments entryId={entry.id} attachments={attachments} scope={scope} />
          </div>
        )}

        {/* ── body — rendered as sent (own source direction) ── */}
        {entry.notes_html && (
          <div className="border-t border-hairline px-2 py-2">
            <EmailBody
              html={entry.notes_html}
              inlineImages={entry.inline_images}
              entryId={entry.id}
              scope={scope}
              attachmentPaths={entry.attachment_paths}
              onSmartLinkClick={(kind, value) =>
                onNavigate?.(kind === 'employee' ? 'employees' : 'books', value)
              }
            />
          </div>
        )}

        {/* ── thread — collapsed cards expand inline ── */}
        <div className="border-t border-hairline bg-surface-raised px-2 py-2">
          <LedgerThread entryId={entry.id} entry={entry} onOpenEntry={onOpenEntry} scope={scope} />
        </div>
      </div>
    </PaneShell>
  )
}

/** The `.read` flex container the slot expects. */
function PaneShell({
  children,
  ariaLabel,
}: {
  children: React.ReactNode
  ariaLabel: string
}): React.JSX.Element {
  return (
    <div
      className="flex min-w-0 flex-1 flex-col overflow-hidden bg-surface"
      role="region"
      aria-label={ariaLabel}
    >
      {children}
    </div>
  )
}

