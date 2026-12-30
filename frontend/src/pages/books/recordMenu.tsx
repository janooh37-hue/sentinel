/**
 * Shared record menu descriptor builder used by all four record action surfaces:
 *   - row   (right-click / row ⋯ / Shift+F10 on RecordsList)
 *   - pane  (Preview pane → More)
 *   - tools (Full record → Tools)
 *   - sheet (Phone full record → More bottom sheet)
 *
 * Groups always appear in this order:
 *   inbox | open | document | editing | admin
 * with Delete last inside Administration (separated when other admin items precede it).
 *
 * Permissions rule: items the user lacks the capability for are omitted (never
 * rendered disabled). Items unavailable due to record state stay visible with
 * `reason` explaining why.
 */
import type { TFunction } from 'i18next'
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FileStack,
  FolderPlus,
  Inbox,
  Link2,
  ListTree,
  Lock,
  Mail,
  MessageSquare,
  Printer,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  SquareArrowOutUpRight,
  Trash2,
  Upload,
  User,
  UserCog,
  UserPen,
  Users,
} from 'lucide-react'
import type { ReactNode } from 'react'

import type { BookRead } from '@/lib/api'
import { bidi } from '@/lib/bidi'
import { pickEmployeeName } from '@/lib/employeeName'
import { BOOKS_LEDGER_CAP } from '@/lib/paperAccess'
import { cn } from '@/lib/utils'
import type { WordReopenTrigger } from '@/components/books/BookWordActions'
import { sendForApprovalLabelKey } from '@/components/books/book-detail-drawer-utils'
import type { EmailViaOutlookHandle } from '@/components/books/useEmailViaOutlook'
import { canSendEmail } from '@/lib/paperAccess'
import type { InboxAction } from '@/components/books/useInboxActions'
import type { AdjustSignatureTrigger } from '@/components/signature/AdjustSignatureAction'
import { reportReviewOf } from './bookStateLabel'
import { deleteBlockReason, deleteReasonKey, isDeleteDraft } from './recordDelete'
import { downloadPaper, type Paper } from './recordPapers'

export type RecordMenuSurface = 'row' | 'pane' | 'tools' | 'sheet'
export type RecordMenuGroupId = 'inbox' | 'open' | 'document' | 'editing' | 'admin'

export interface RecordMenuItem {
  key: string
  label: string
  icon: ReactNode
  onSelect?: () => void
  /** Why the item cannot run right now (keeps item focusable, aria-disabled). */
  reason?: string
  pending?: boolean
  variant?: 'danger'
  /** Secondary helper line (e.g. destructive hint or mobile sheet subtitle). */
  hint?: string
  /** Sub-line identifying a target person (e.g. employee or author name · G-number). */
  sub?: ReactNode
  /** Insert a divider before this item when preceded by another item in its group. */
  sepBefore?: boolean
  testId?: string
  /** Direct file link (used for Download signed PDF). */
  href?: string
  downloadName?: string
}

export interface RecordMenuInboxHeader {
  from: string
  purpose: string
  note?: string | null
}

export interface RecordMenuGroup {
  id: RecordMenuGroupId
  label?: string
  inboxHeader?: RecordMenuInboxHeader
  items: RecordMenuItem[]
}

export interface ReplyActionDescriptor {
  key: string
  label: string
  icon: ReactNode
  onSelect: () => void
}

export interface BuildRecordMenuContext {
  surface: RecordMenuSurface
  book: BookRead
  t: TFunction
  language: string
  navigate: (to: string) => void
  has: (cap: string) => boolean
  isScopedRole: boolean
  canEdit: boolean
  canMutateCurrent: boolean
  canOverrideState: boolean
  canManageRevisionAccess: boolean
  /** Detail-only G-number of the record's author (never read from a bare list row). */
  creatorG: string | null | undefined
  /** Primary PDF paper for Download PDF / row+pane Print. */
  downloadPdf?: Paper
  /** Conditional Tools / Sheet items. */
  canManageIncludedPapers?: boolean
  addToPdfPending?: boolean
  canManageSignedPaper?: boolean
  signedPdfUrl?: string | null
  /** The surface already offers "Download signed" outside this menu (pane workflow button). */
  signedDownloadShown?: boolean
  canReroute?: boolean
  canScanSigned?: boolean
  scanBusy?: boolean
  /** Send for approval gate & whether it is already shown as a workflow button. */
  showSendForApproval?: boolean
  sendForApprovalAlreadyShown?: boolean
  /** Trigger-lifted components. */
  wordReopenTrigger?: WordReopenTrigger | null
  wordReopenVersionNo?: number
  adjustSigTrigger?: AdjustSignatureTrigger | null
  /** Phone-only workflow overflow items. */
  markUp?: { armed: boolean; onSelect: () => void }
  forwardToBranch?: { pending: boolean; onSelect: () => void }
  rebuildVehicleLetter?: { pending: boolean; onSelect: () => void }
  /** Shared Outlook handoff handle. */
  emailViaOutlook?: Pick<EmailViaOutlookHandle, 'run' | 'pending' | 'disabledReason'>
  /** Preview pane only: Add to email basket. */
  basket?: { reason?: string; onSelect: () => void }
  /** Shared inbox + reply descriptors. */
  inboxActions?: InboxAction[]
  replyActions?: ReplyActionDescriptor[]
  /** Action handlers. */
  onOpenFull?: () => void
  onPrint?: () => void
  onCopyRef?: () => void
  onAddToPdf?: () => void
  onSend?: () => void
  onTrackDelivery?: () => void
  onLink?: () => void
  onViewLinked?: () => void
  onFileInFolder?: () => void
  onChangeLevel?: () => void
  onSendForApproval?: () => void
  onReroute?: () => void
  onScanSigned?: () => void
  onReplaceSigned?: () => void
  onOverrideState?: () => void
  onRevisionAccess?: () => void
  onUnfileSigned?: () => void
  onDelete?: () => void
}

function personSub(name: string, id: string | null | undefined): ReactNode | undefined {
  const cleanName = name.trim()
  const cleanId = id?.trim() ?? ''
  if (!cleanName && !cleanId) return undefined
  if (!cleanName) return <bdi dir="ltr" className="font-mono tabular-nums">{cleanId}</bdi>
  if (!cleanId) return <bdi>{cleanName}</bdi>
  return (
    <>
      <bdi>{cleanName}</bdi>
      {' · '}
      <bdi dir="ltr" className="font-mono tabular-nums">{cleanId}</bdi>
    </>
  )
}

export function buildRecordMenu(ctx: BuildRecordMenuContext): RecordMenuGroup[] {
  const {
    surface,
    book,
    t,
    language,
    navigate,
    has,
    isScopedRole,
    canEdit,
    canMutateCurrent,
    canOverrideState,
    canManageRevisionAccess,
    creatorG,
  } = ctx
  const isSheet = surface === 'sheet'
  const iconCls = isSheet ? 'h-5 w-5 shrink-0' : 'h-3.5 w-3.5'
  const state = book.approval_state ?? 'none'
  const review = reportReviewOf(book)

  const groups: RecordMenuGroup[] = []

  // ── 1. Inbox ───────────────────────────────────────────────────────────────
  const inbox = book.my_inbox
  const inboxItems: RecordMenuItem[] = (ctx.inboxActions ?? []).map((item) => ({
    key: item.key,
    label: item.label,
    icon: item.icon,
    pending: item.pending,
    onSelect: item.onSelect,
  }))
  if (inbox && inboxItems.length > 0) {
    const senderName = pickEmployeeName(
      { name_en: inbox.sent_by_name ?? '', name_ar: inbox.sent_by_name_ar },
      language,
    )
    groups.push({
      id: 'inbox',
      inboxHeader: {
        from: t('books.send.sentToYou', { name: bidi(senderName) }),
        purpose: t(`books.send.purposes.${inbox.purpose}`),
        note: inbox.note,
      },
      items: inboxItems,
    })
  }

  // ── 2. Open ────────────────────────────────────────────────────────────────
  const openItems: RecordMenuItem[] = []
  if (surface === 'row' && ctx.onOpenFull) {
    openItems.push({
      key: 'open',
      label: t('books.pane.openRecord'),
      icon: <ExternalLink className={cn(iconCls, 'rtl:-scale-x-100')} aria-hidden="true" />,
      onSelect: ctx.onOpenFull,
    })
  }
  if (surface === 'row' || surface === 'pane') {
    openItems.push({
      key: 'openNewTab',
      label: t('books.list.openNewTab'),
      icon: <SquareArrowOutUpRight className={cn(iconCls, 'rtl:-scale-x-100')} aria-hidden="true" />,
      onSelect: () => window.open(`/books/${book.id}`, '_blank', 'noopener'),
    })
  }
  if (!isScopedRole && has(BOOKS_LEDGER_CAP)) {
    openItems.push({
      key: 'routing',
      label: t('books.record.openRoutingDesk'),
      icon: <Inbox className={iconCls} aria-hidden="true" />,
      onSelect: () => navigate(`/ledger?tab=books&book=${book.id}`),
    })
  }
  if (has('employees.view') && book.employee_id) {
    const empId = book.employee_id
    openItems.push({
      key: 'employee',
      label: t('books.record.employeeProfile'),
      icon: <User className={iconCls} aria-hidden="true" />,
      sub: personSub(book.employee_name_snapshot ?? '', empId),
      onSelect: () => navigate(`/employees/${encodeURIComponent(empId)}`),
    })
  }
  if (has('employees.view') && creatorG) {
    const authorName = pickEmployeeName(
      { name_en: book.created_by_name ?? '', name_ar: book.created_by_name_ar },
      language,
    )
    openItems.push({
      key: 'author',
      label: t('books.record.authorProfile'),
      icon: <UserPen className={iconCls} aria-hidden="true" />,
      sub: personSub(authorName, creatorG),
      onSelect: () => navigate(`/employees/${encodeURIComponent(creatorG)}`),
    })
  }
  if (openItems.length > 0) {
    groups.push({ id: 'open', label: t('books.record.toolsOpen'), items: openItems })
  }

  // ── 3. Document ────────────────────────────────────────────────────────────
  const docItems: RecordMenuItem[] = []
  const canPrint =
    surface === 'tools' || surface === 'sheet'
      ? Boolean(ctx.onPrint)
      : ctx.downloadPdf !== undefined && Boolean(ctx.onPrint)
  if (canPrint && ctx.onPrint) {
    docItems.push({
      key: 'print',
      label: t('books.record.print'),
      icon: <Printer className={iconCls} aria-hidden="true" />,
      hint: isSheet ? t('books.record.hint.print') : undefined,
      onSelect: ctx.onPrint,
    })
  }
  // "Download signed" (Tools/sheet item, or the pane's workflow button) already fetches a
  // filed signed copy; a Download PDF that would fetch the same file is a duplicate.
  const signedDownloadShown =
    ctx.signedDownloadShown === true ||
    ((surface === 'tools' || isSheet) && state === 'approved' && Boolean(ctx.signedPdfUrl))
  if (!isSheet && ctx.downloadPdf !== undefined && !(signedDownloadShown && ctx.downloadPdf.kind === 'signed')) {
    const pdf = ctx.downloadPdf
    docItems.push({
      key: 'downloadPdf',
      label: t('books.list.downloadPdf'),
      icon: <Download className={iconCls} aria-hidden="true" />,
      onSelect: () => downloadPaper(pdf),
    })
  }
  if (surface === 'row' && ctx.onCopyRef) {
    docItems.push({
      key: 'copyRef',
      label: t('books.record.copyRef'),
      icon: <Copy className={iconCls} aria-hidden="true" />,
      onSelect: ctx.onCopyRef,
    })
  }
  if (!isScopedRole && canSendEmail(ctx.has) && ctx.emailViaOutlook) {
    const email = ctx.emailViaOutlook
    docItems.push({
      key: 'email',
      label: t('books.record.emailViaOutlook'),
      icon: <Mail className={iconCls} aria-hidden="true" />,
      hint: isSheet ? t('books.record.hint.email') : undefined,
      reason: email.disabledReason,
      pending: email.pending,
      onSelect: () => void email.run(),
    })
  }
  if (surface === 'pane' && canSendEmail(ctx.has) && ctx.basket) {
    docItems.push({
      key: 'basket',
      label: t('basket.add'),
      icon: <Mail className={iconCls} aria-hidden="true" />,
      reason: ctx.basket.reason,
      onSelect: ctx.basket.onSelect,
    })
  }
  if (ctx.canManageIncludedPapers && ctx.onAddToPdf) {
    docItems.push({
      key: 'addToPdf',
      label: t(ctx.has('documents.generate') ? 'books.includedPapers.addToPdf' : 'books.includedPapers.orderHeading'),
      icon: <FileStack className={iconCls} aria-hidden="true" />,
      hint: isSheet && ctx.has('documents.generate') ? t('books.record.hint.pdf') : undefined,
      pending: ctx.addToPdfPending,
      onSelect: ctx.onAddToPdf,
    })
  }
  if (!isScopedRole && book.can_send === true && ctx.onSend) {
    docItems.push({
      key: 'send',
      label: t('books.send.menu'),
      icon: <Send className={iconCls} aria-hidden="true" />,
      hint: isSheet ? t('books.send.hint') : undefined,
      testId: surface === 'tools' ? 'record-send-trigger' : isSheet ? 'record-more-send' : undefined,
      onSelect: ctx.onSend,
    })
  }
  if (!isScopedRole && book.access_scope === 'full' && ctx.onTrackDelivery) {
    docItems.push({
      key: 'trackDelivery',
      label: t('books.send.trackDelivery'),
      icon: <Users className={iconCls} aria-hidden="true" />,
      onSelect: ctx.onTrackDelivery,
    })
  }
  for (const item of ctx.replyActions ?? []) {
    docItems.push({
      key: item.key,
      label: item.label,
      icon: item.icon,
      onSelect: item.onSelect,
    })
  }
  if (canEdit && book.access_scope === 'full' && ctx.onLink) {
    docItems.push({
      key: 'link',
      label: t('books.thread.linkRecord'),
      icon: <Link2 className={iconCls} aria-hidden="true" />,
      onSelect: ctx.onLink,
    })
  }
  if (!isScopedRole && book.access_scope === 'full' && ctx.onViewLinked) {
    docItems.push({
      key: 'linked',
      label: t('books.thread.viewLinked'),
      icon: <ListTree className={iconCls} aria-hidden="true" />,
      onSelect: ctx.onViewLinked,
    })
  }
  if (!isScopedRole && has(BOOKS_LEDGER_CAP) && book.access_scope === 'full' && ctx.onFileInFolder) {
    docItems.push({
      key: 'folder',
      label: t('books.record.fileInFolder'),
      icon: <FolderPlus className={iconCls} aria-hidden="true" />,
      onSelect: ctx.onFileInFolder,
    })
  }
  if (!isScopedRole && book.can_change_confidentiality === true && ctx.onChangeLevel) {
    docItems.push({
      key: 'level',
      label: t('books.confidentiality.menu'),
      icon: <Lock className={iconCls} aria-hidden="true" />,
      hint: isSheet ? t(`books.confidentiality.levels.${book.confidentiality}`) : undefined,
      testId: surface === 'tools' ? 'record-level-trigger' : isSheet ? 'record-more-level' : undefined,
      onSelect: ctx.onChangeLevel,
    })
  }
  if ((surface === 'tools' || isSheet) && state === 'approved' && ctx.signedPdfUrl) {
    docItems.push({
      key: 'downloadSigned',
      label: t('books.record.downloadSigned'),
      icon: isSheet ? <Check className={iconCls} aria-hidden="true" /> : <Download className={iconCls} aria-hidden="true" />,
      href: ctx.signedPdfUrl,
      downloadName: `${book.ref_number}-signed.pdf`,
    })
  }
  if (docItems.length > 0) {
    groups.push({ id: 'document', label: t('books.record.toolsDocument'), items: docItems })
  }

  // ── 4. Editing ─────────────────────────────────────────────────────────────
  const editItems: RecordMenuItem[] = []
  if (isSheet && ctx.markUp) {
    editItems.push({
      key: 'markUp',
      label: t('books.annotations.mark'),
      icon: <MessageSquare className={iconCls} aria-hidden="true" />,
      hint: ctx.markUp.armed ? t('books.annotations.markingOn') : undefined,
      testId: 'record-more-markup',
      onSelect: ctx.markUp.onSelect,
    })
  }
  if (isSheet && ctx.forwardToBranch) {
    editItems.push({
      key: 'forwardToBranch',
      label: t('books.fleetReporter.forward'),
      icon: <Send className={iconCls} aria-hidden="true" />,
      pending: ctx.forwardToBranch.pending,
      onSelect: ctx.forwardToBranch.onSelect,
    })
  }
  if (isSheet && ctx.rebuildVehicleLetter) {
    editItems.push({
      key: 'rebuildVehicleLetter',
      label: t('books.fleetReporter.rebuild'),
      icon: <RefreshCw className={iconCls} aria-hidden="true" />,
      hint: t('books.fleetReporter.rebuildHint'),
      pending: ctx.rebuildVehicleLetter.pending,
      onSelect: ctx.rebuildVehicleLetter.onSelect,
    })
  }
  if (
    !book.voided_at &&
    ctx.showSendForApproval &&
    state !== 'pending' &&
    !ctx.sendForApprovalAlreadyShown &&
    ctx.onSendForApproval
  ) {
    editItems.push({
      key: 'submit',
      label: t(sendForApprovalLabelKey(state, { isScopedRole, review })),
      icon: <Send className={iconCls} aria-hidden="true" />,
      onSelect: ctx.onSendForApproval,
    })
  }
  if (ctx.wordReopenTrigger && !(isSheet && isScopedRole)) {
    const word = ctx.wordReopenTrigger
    editItems.push({
      key: 'word',
      label: word.label,
      icon: word.icon,
      hint: isSheet
        ? t('books.record.hint.word', { v: (ctx.wordReopenVersionNo ?? 0) + 1 })
        : undefined,
      reason: isSheet && word.disabled ? t('books.word.needsPc') : undefined,
      pending: !isSheet && word.disabled,
      onSelect: () => word.onClick(),
    })
  }
  if (!isScopedRole && ctx.canReroute && ctx.onReroute) {
    editItems.push({
      key: 'reroute',
      label: t('books.approval.reroute'),
      icon: <UserCog className={iconCls} aria-hidden="true" />,
      hint: isSheet ? t('books.record.hint.reroute') : undefined,
      onSelect: ctx.onReroute,
    })
  }
  if (!isScopedRole && ctx.canScanSigned && ctx.onScanSigned) {
    editItems.push({
      key: 'scanSigned',
      label: t(book.approval_state === 'awaiting_scan' ? 'books.pane.scanSignedCopy' : 'books.pane.upload'),
      icon: <Upload className={iconCls} aria-hidden="true" />,
      pending: ctx.scanBusy,
      onSelect: ctx.onScanSigned,
    })
  }
  if (!isScopedRole && ctx.adjustSigTrigger) {
    const sig = ctx.adjustSigTrigger
    editItems.push({
      key: 'adjustSignature',
      label: sig.label,
      icon: sig.icon,
      hint: isSheet ? t('books.record.hint.adjust') : undefined,
      onSelect: () => sig.onClick(),
    })
  }
  if (!isScopedRole && ctx.canManageSignedPaper && ctx.onReplaceSigned) {
    editItems.push({
      key: 'replaceSigned',
      label: t('books.pane.replaceSigned'),
      icon: <RefreshCw className={iconCls} aria-hidden="true" />,
      hint: isSheet ? t('books.record.hint.replace') : undefined,
      onSelect: ctx.onReplaceSigned,
    })
  }
  if (editItems.length > 0) {
    groups.push({ id: 'editing', label: t('books.record.toolsEditing'), items: editItems })
  }

  // ── 5. Administration ──────────────────────────────────────────────────────
  const adminItems: RecordMenuItem[] = []
  if (!isScopedRole) {
    if (canOverrideState && canMutateCurrent && ctx.onOverrideState) {
      adminItems.push({
        key: 'override',
        label: t('books.stateOverride.trigger'),
        icon: <ShieldAlert className={iconCls} aria-hidden="true" />,
        variant: 'danger',
        hint: t('books.record.hint.state'),
        testId: surface === 'tools' || isSheet ? 'state-override-trigger' : undefined,
        onSelect: ctx.onOverrideState,
      })
    }
    if (canManageRevisionAccess && ctx.onRevisionAccess) {
      adminItems.push({
        key: 'revisionAccess',
        label: t('books.approval.revisionAccess'),
        icon: <ShieldCheck className={iconCls} aria-hidden="true" />,
        hint: isSheet ? t('books.record.hint.access') : undefined,
        testId: surface === 'tools' || isSheet ? 'revision-access-trigger' : undefined,
        onSelect: ctx.onRevisionAccess,
      })
    }
    if (ctx.canManageSignedPaper && ctx.onUnfileSigned) {
      adminItems.push({
        key: 'unfile',
        label: t('books.pane.unfileSignedBtn'),
        icon: <Trash2 className={iconCls} aria-hidden="true" />,
        variant: 'danger',
        hint: t('books.record.hint.unfile'),
        onSelect: ctx.onUnfileSigned,
      })
    }
  }
  const delBlock = deleteBlockReason(book, { has, isScopedRole })
  const deleteVisible = delBlock !== 'noCapability' && delBlock !== 'restricted'
  const delReasonKey = deleteReasonKey(delBlock)
  if (deleteVisible && ctx.onDelete) {
    adminItems.push({
      key: 'delete',
      label: isDeleteDraft(book) ? t('books.record.deleteDraft') : t('books.record.delete'),
      icon: <Trash2 className={iconCls} aria-hidden="true" />,
      variant: 'danger',
      hint: t('books.record.hint.delete'),
      reason: delReasonKey
        ? t(delReasonKey, { action: t('books.stateOverride.trigger') })
        : undefined,
      sepBefore: adminItems.length > 0,
      testId: surface === 'tools' ? 'record-delete-trigger' : isSheet ? 'record-more-delete' : undefined,
      onSelect: ctx.onDelete,
    })
  }
  if (adminItems.length > 0) {
    groups.push({ id: 'admin', label: t('books.record.toolsAdmin'), items: adminItems })
  }

  return groups
}
