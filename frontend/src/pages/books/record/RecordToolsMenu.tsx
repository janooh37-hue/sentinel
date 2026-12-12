/**
 * RecordToolsMenu — the header's Tools dropdown. Consumes the shared
 * `buildRecordMenu` descriptor list and `RecordMenuItems` renderer so its
 * order, labels, grouping and gates match the row menu and preview pane.
 */
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { Wrench } from 'lucide-react'

import { HeaderBtn } from '../HeaderBtn'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useReplyActions } from '@/components/books/useReplyActions'
import { useInboxActions } from '@/components/books/useInboxActions'
import { buildRecordMenu } from '../recordMenu'
import { RecordMenuItems } from '../RecordMenuItems'
import { displayedPapersOf, pickDownloadPdf } from '../recordPapers'
import { useRecordPrint } from '../useRecordPrintMode'
import type { RecordPieceProps } from './recordActions'

export function RecordToolsMenu({ book, caps, view, actions }: RecordPieceProps): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const print = useRecordPrint()
  const {
    has,
    canEdit,
    canMutateCurrent,
    isScopedRole,
    canOverrideState,
    canManageRevisionAccess,
    canManageIncludedPapers,
    canManageSignedPaper,
    showSendForApproval,
  } = caps
  const {
    current,
    liveVersion,
    pdfUrl,
    recordHasPapers,
    emailingRecord,
    scanBusy,
    wordReopenTrigger,
    adjustSigTrigger,
    nextStep,
  } = view
  const { openOverlay, emailViaOutlook, setUnfileOpen, pickSignedFile, pickReplacementFile, requestDelete, submitReport } = actions
  const reply = useReplyActions(book, openOverlay)
  const inboxActions = useInboxActions(book)
  if (!book) return null

  const overflow = nextStep?.overflow ?? []
  const canReroute = overflow.includes('reroute')
  const canScanSigned = caps.showFileSigned && nextStep?.primary !== 'scanSigned'
  const displayedPapers = displayedPapersOf(book, {
    isScopedRole,
    current,
    liveVersion,
    pdfUrl,
  })
  const downloadPdf = pickDownloadPdf(book, displayedPapers)
  const sendForApprovalAlreadyShown =
    nextStep?.primary === 'sendForApproval' ||
    (nextStep?.secondary.includes('sendForApproval') ?? false)

  const groups = buildRecordMenu({
    surface: 'tools',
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
    downloadPdf,
    canManageIncludedPapers,
    canManageSignedPaper,
    signedPdfUrl: current?.signed_pdf_url,
    canReroute,
    canScanSigned,
    scanBusy,
    showSendForApproval,
    sendForApprovalAlreadyShown,
    wordReopenTrigger,
    adjustSigTrigger,
    emailViaOutlook: {
      run: emailViaOutlook,
      pending: emailingRecord,
      disabledReason: recordHasPapers ? undefined : t('books.reason.emailNoDoc'),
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
    onSendForApproval: isScopedRole ? () => submitReport(book.id) : () => openOverlay('submit'),
    onReroute: () => openOverlay('submit'),
    onScanSigned: pickSignedFile,
    onReplaceSigned: pickReplacementFile,
    onOverrideState: () => openOverlay('override'),
    onRevisionAccess: () => openOverlay('revision-access'),
    onUnfileSigned: () => setUnfileOpen(true),
    onDelete: requestDelete,
  })

  // modal={false}: its items open confirm dialogs, and Radix's modal menu leaves
  // `pointer-events: none` on <body> when a dialog opens from it (page dead after Cancel/Delete).
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <HeaderBtn
          icon={<Wrench className="h-3.5 w-3.5" aria-hidden="true" />}
          label={t('books.record.tools')}
          tone="plain"
        />
      </DropdownMenuTrigger>
      {/* Portaled outside the print-hidden header: without the marker the
          still-open menu lands on the sheet when Print runs from it. */}
      <DropdownMenuContent align="end" side="bottom" data-print-hide>
        <RecordMenuItems groups={groups} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
