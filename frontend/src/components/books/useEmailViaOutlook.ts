/**
 * Shared "Email via Outlook" handoff for a single record.
 * Builds the exact same one-item basket prefill the tray builds (subject/body
 * templates, reference PDF, book link) and routes to `/ledger/email`.
 * Used by BookRecordPage, RecordPane and useRecordRowMenu so there is one path.
 */
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'

import { apiErrorMessage, type BookRead, type BookVersionRead } from '@/lib/api'
import { buildBasketPrefill } from '@/lib/basketEmail'
import { basketKey } from '@/lib/emailBasket'
import { DRAFT_TEMPLATES_KEY, messageTemplatesApi } from '@/lib/messageTemplates'
import { getRecentRecipientsForForm } from '@/lib/recentRecipients'
import { toast } from '@/lib/toast'
import { useCapabilities } from '@/lib/useCapabilities'
import { canSendEmail } from '@/lib/paperAccess'
import { currentVersionOf } from '@/pages/books/recordPapers'
import { buildRecordBasketItem } from '@/pages/books/recordsBasket'

export interface EmailViaOutlookHandle {
  run: (overrideBook?: BookRead) => Promise<void>
  pending: boolean
  disabledReason: string | undefined
  hasDocument: boolean
  available: boolean
}

export function useEmailViaOutlook(
  book: BookRead | null | undefined,
  opts?: { current?: Pick<BookVersionRead, 'document_id'> | null },
): EmailViaOutlookHandle {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const available = canSendEmail(has)
  const [pending, setPending] = useState(false)

  const current = opts?.current !== undefined ? opts.current : (book ? currentVersionOf(book) : undefined)
  const hasDocument = current?.document_id != null
  const disabledReason = hasDocument ? undefined : t('books.reason.emailNoDoc')

  const run = useCallback(
    async (overrideBook?: BookRead): Promise<void> => {
      const target = overrideBook ?? book
      if (!target || pending || !available) return
      const targetCurrent =
        overrideBook && overrideBook !== book
          ? currentVersionOf(overrideBook)
          : current
      if (targetCurrent?.document_id == null) return
      setPending(true)
      try {
        // Load draft overrides on demand (never on mount, because scoped roles get 403).
        const draftOverrides = await qc
          .ensureQueryData({
            queryKey: DRAFT_TEMPLATES_KEY,
            queryFn: messageTemplatesApi.drafts,
            staleTime: 60_000,
          })
          .then((data) => data.overrides)
          .catch(() => undefined)
        const item = await buildRecordBasketItem(target)
        if (!item) {
          toast.error(t('basket.addError'))
          return
        }
        const key = basketKey(item)
        // Learned recipients stay keyed by form kind; drop basketKey so a
        // successful handoff never clears a same-kind basket the operator is filling.
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { basketKey: _droppedBasketKey, ...prefill } = buildBasketPrefill(
          [item],
          getRecentRecipientsForForm(key),
          draftOverrides,
        )
        navigate('/ledger/email', { state: { composePrefill: prefill } })
      } catch (err) {
        toast.error(apiErrorMessage(err))
      } finally {
        setPending(false)
      }
    },
    [book, current, pending, navigate, qc, t, available],
  )

  return { run, pending, disabledReason, hasDocument, available }
}
