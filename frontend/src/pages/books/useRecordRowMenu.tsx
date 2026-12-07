/**
 * Records page — the row menu's items and the dialogs they open. The page owns
 * this hook so dialogs outlive the closed menu (and its row).
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { toast } from '@/lib/toast'

import { api } from '@/lib/api'
import type { BookRead } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { copyToClipboard } from '@/lib/clipboard'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useCapabilities } from '@/lib/useCapabilities'
import {
  scopedReporterActionFor,
  shouldShowSendForApproval,
} from '@/components/books/book-detail-drawer-utils'
import { RecordActionDialogs, type RecordDialogKind } from '@/components/books/RecordActionDialogs'
import { useEmailViaOutlook } from '@/components/books/useEmailViaOutlook'
import { useInboxActions } from '@/components/books/useInboxActions'
import { useReplyActions } from '@/components/books/useReplyActions'
import {
  AdjustSignatureAction,
  type AdjustSignatureTrigger,
} from '@/components/signature/AdjustSignatureAction'
import { reportReviewOf } from './bookStateLabel'
import { buildRecordMenu, type RecordMenuGroup } from './recordMenu'
import { openRecordPrint, papersOf, pickDownloadPdf } from './recordPapers'

function currentVersionInfo(book: BookRead) {
  const versions = book.versions ?? []
  const liveVersion = versions.length ? versions[versions.length - 1] : undefined
  const current =
    (book.selected_version_id != null
      ? versions.find((v) => v.id === book.selected_version_id)
      : undefined) ?? liveVersion
  const isLiveCurrent = current != null && current.version_no === liveVersion?.version_no
  const canMutateCurrent =
    Boolean(book.can_write) && book.access_scope !== 'assigned_revision' && isLiveCurrent
  return { current, canMutateCurrent }
}

/** Row-menu items for a record plus the dialogs they open (render `dialogs` once on the page). */
export function useRecordRowMenu({
  open,
  isScopedRole,
  onSubmit,
  onDeleted,
}: {
  open: (id: number) => void
  isScopedRole: boolean
  onSubmit?: (id: number) => void
  onDeleted?: (id: number) => void
}): {
  itemsFor: (book: BookRead) => RecordMenuGroup[]
  dialogs: React.ReactNode
  /** The row whose menu opened last (kept after it closes, so dialogs it started stay bound). */
  target: BookRead | null
  onMenuOpen: (book: BookRead) => void
} {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { user } = useAuth()
  const { has } = useCapabilities()
  const [dialog, setDialog] = useState<{ kind: RecordDialogKind; book: BookRead } | null>(null)
  const [menuBook, setMenuBook] = useState<BookRead | null>(null)
  const [adjustSigTrigger, setAdjustSigTrigger] = useState<AdjustSignatureTrigger | null>(null)

  const detail = useQuery({
    queryKey: ['books', 'detail-peek', menuBook?.id],
    queryFn: () => api.getBook(menuBook!.id, undefined, { markRead: false }),
    enabled: menuBook !== null,
  })
  const target = detail.isError ? null : detail.data ?? menuBook
  const targetInfo = target ? currentVersionInfo(target) : null

  const reply = useReplyActions(target)
  const inbox = useInboxActions(target, undefined, { markRead: true })
  const emailViaOutlook = useEmailViaOutlook(target, { current: targetInfo?.current })

  const itemsFor = (row: BookRead): RecordMenuGroup[] => {
    if (menuBook?.id === row.id && detail.isError) return []
    const book = target?.id === row.id ? target : row
    const peekDetail = detail.data?.id === row.id ? detail.data : null
    const isTarget = target?.id === row.id
    const papers = papersOf(book, { isScopedRole })
    const pdf = pickDownloadPdf(book, papers)
    const { current, canMutateCurrent } = currentVersionInfo(book)
    const canEdit = has('books.edit') && !!book.can_write
    const canOverrideState = has('books.override_state') && !!book.can_write
    const canManageRevisionAccess = has('users.manage')
    const canSubmitBook = has('books.submit') && !!book.can_write
    const reporterAction = scopedReporterActionFor(book, user?.id)
    const isInmateReport =
      scopedRoleOf(user) === 'inmate_reporter' &&
      book.ref_number.startsWith('REPORT-') &&
      reporterAction !== 'read-only'
    const review = reportReviewOf(book)
    const showSendForApproval = shouldShowSendForApproval(book, {
      canMutateCurrent,
      canSubmitBook,
      isScopedRole,
      isInmateReport,
      reporterAction,
      review,
    })

    return buildRecordMenu({
      surface: 'row',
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
      // List rows carry no created_by_g; read strictly from the peek detail.
      creatorG: peekDetail?.created_by_g ?? null,
      downloadPdf: pdf,
      showSendForApproval,
      adjustSigTrigger: isTarget ? adjustSigTrigger : null,
      emailViaOutlook: {
        run: () => emailViaOutlook.run(book),
        pending: emailViaOutlook.pending,
        disabledReason: current?.document_id != null ? undefined : t('books.reason.emailNoDoc'),
      },
      inboxActions: isTarget ? inbox : [],
      replyActions: isTarget ? reply.actions : [],
      onOpenFull: () => open(book.id),
      onPrint: pdf ? () => openRecordPrint(book.id, pdf, navigate) : undefined,
      onCopyRef: () => {
        void copyToClipboard(book.ref_number).then((ok) => {
          if (ok) toast.success(t('books.record.copiedRef'), { reference: book.ref_number })
          else toast.error(t('common.copyFailed'))
        })
      },
      onSend: () => setDialog({ kind: 'send', book }),
      onTrackDelivery: () => setDialog({ kind: 'delivery', book }),
      onLink: () => setDialog({ kind: 'link', book }),
      onViewLinked: () => setDialog({ kind: 'thread', book }),
      onFileInFolder: () => setDialog({ kind: 'folder', book }),
      onChangeLevel: () => setDialog({ kind: 'level', book }),
      onSendForApproval: onSubmit ? () => onSubmit(book.id) : undefined,
      onOverrideState: () => setDialog({ kind: 'override', book }),
      onRevisionAccess: () => setDialog({ kind: 'revision-access', book }),
      onDelete: () => setDialog({ kind: 'delete', book }),
    })
  }

  const showAdjustSigHost =
    !isScopedRole &&
    targetInfo?.canMutateCurrent === true &&
    targetInfo.current?.document_id != null

  const dialogs = (
    <>
      {reply.dialog}
      {showAdjustSigHost && targetInfo?.current?.document_id != null ? (
        <AdjustSignatureAction
          documentId={targetInfo.current.document_id}
          hideTrigger
          onTriggerChange={setAdjustSigTrigger}
        />
      ) : null}
      <RecordActionDialogs
        kind={dialog?.kind ?? null}
        book={dialog?.book ?? null}
        onClose={() => setDialog(null)}
        onDeleted={onDeleted}
      />
    </>
  )
  return { itemsFor, dialogs, target, onMenuOpen: setMenuBook }
}
