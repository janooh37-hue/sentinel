/**
 * Record "next step" model — one pure answer to "what is this record waiting
 * for, and what can I do about it?", shared by the record page header/dock and
 * the Records pane so both agree (prototype `nextStep`, clarity P3).
 *
 * Output: a status sentence (`books.status.<key>` + vars), an optional quote
 * (the returner's note), AT MOST ONE primary action, labelled secondary
 * actions and the overflow (Tools / More) list. Actions the caller's
 * capabilities rule out are omitted; actions that exist but cannot run now stay
 * in place with a `disabled` reason key (`books.reason.*`).
 *
 * Pure: no React, no i18n. Consumers render `t(`books.status.${status.key}`,
 * status.vars)` and map each `ActionId` to its handler.
 */
import type { BookApprovalStepRead, BookRead, BookVersionRead } from '@/lib/api'
import {
  canFileSignedCopy,
  canSendForApproval,
  isFleetLetter,
  type ScopedReporterAction,
} from '@/components/books/book-detail-drawer-utils'
import { approvalStageLabel, approverStep } from '@/components/books/reviewers'
import { parseUtcMs } from '@/lib/time'
import { pickEmployeeName } from '@/lib/employeeName'
import { canAuthorBook, canSendEmail } from '@/lib/paperAccess'

import { deleteBlockReason, deleteReasonKey, isDeleteDraft } from './recordDelete'
import { reportReviewOf } from './bookStateLabel'

export type ActionId =
  | 'sendForApproval'
  | 'continueEditing'
  | 'print'
  | 'email'
  | 'addToPdf'
  | 'deleteDraft'
  | 'deleteRecord'
  | 'finishEditing'
  | 'discardDraft'
  | 'sign'
  | 'forwardToBranch'
  | 'returnForChanges'
  | 'reject'
  | 'markUp'
  | 'reroute'
  | 'scanSigned'
  | 'approveReviewed'
  | 'requestChanges'
  | 'downloadSigned'
  | 'adjustSignature'
  | 'replaceSigned'
  | 'removeSigned'
  | 'changeState'
  | 'revise'
  | 'rebuildVehicleLetter'

/** Suffix under `books.status.` — one per row of the state table. */
export type StatusKey =
  | 'draft'
  | 'noDoc'
  | 'wordActive'
  | 'pendingMine'
  | 'pendingOther'
  | 'reviewMine'
  | 'awaitingScan'
  | 'approved'
  | 'returned'
  | 'rejected'
  | 'voided'
  | 'pendingOtherNoName'
  | 'approvedNoName'
  | 'returnedNoName'
  | 'rejectedNoName'
  | 'approvedNoDate'
  | 'approvedNoNameNoDate'
  | 'wordActiveNoName'
  | 'reportUnsent'
  | 'reportPending'
  | 'reportSeen'
  | 'reportReviewMine'
  | 'reportReviewed'
  | 'pendingStageMine'
  | 'pendingStageOther'

/** Full i18n key of a disabled-action explanation. */
export type ReasonKey =
  | 'books.reason.inFlight'
  | 'books.reason.wordSession'
  | 'books.reason.reviseNoTemplate'
  | 'books.reason.reviseNotCurrent'
  | 'books.reason.reviseReporterLocked'
  | 'books.word.needsPc'
  | 'books.reason.emailNoDoc'

export type ReviseBlockReason = 'noTemplate' | 'notCurrent' | 'reporterLocked'

export interface NextStepContext {
  /** The user's capability check (`useCapabilities().has`). */
  has: (cap: string) => boolean
  /** `has('books.edit') && book.can_write`. */
  canEdit: boolean
  /** `has('documents.generate') && book.can_write` — without it Revise and Continue are not offered. */
  canGenerate: boolean
  /** Writable full access AND the live revision (BRP `canMutateCurrent`). */
  canMutateCurrent: boolean
  isScopedRole: boolean
  /** Inmate-specific REPORT- editing is kept separate from the shared role ceiling. */
  isInmateReport?: boolean
  /** `scopedReporterActionFor(book, user.id)`; `'read-only'` for everyone else. */
  reporterAction: ScopedReporterAction
  /** The user holds the pending approver step of the live revision (BRP `isAssignee`). */
  isAssignee: boolean
  /** The user holds a pending advisory-reviewer step of the live revision. */
  isReviewer: boolean
  /** A document (generated or imported PDF) exists to print / attach / email. */
  hasDocument: boolean
  /** BRP `canManageIncludedPapers` — gates "Add to PDF". */
  canManageIncludedPapers: boolean
  /** Epoch ms; the `{{ago}}` var is relative to it. */
  now: number
  /** BCP-47 locale for the `{{ago}}` var. */
  locale: string
}

export type ReviseContext = Pick<
  NextStepContext,
  'canMutateCurrent' | 'isScopedRole' | 'reporterAction' | 'isInmateReport'
>

export interface NextStep {
  status: { key: StatusKey; vars: Record<string, string> }
  /** The returner's note for returned / rejected records. */
  quote?: string
  primary?: ActionId
  secondary: ActionId[]
  overflow: ActionId[]
  /** The primary opens the sign-and-approve flow (BRP `action === 'decide'`). */
  decide?: boolean
  disabled?: Partial<Record<ActionId, ReasonKey>>
}

/** The revision BRP treats as "current": the server-selected one, else the live (last) one. */
function currentVersionOf(book: BookRead): BookVersionRead | undefined {
  const versions = book.versions ?? []
  const live = versions.length ? versions[versions.length - 1] : undefined
  return (
    (book.selected_version_id != null
      ? versions.find((v) => v.id === book.selected_version_id)
      : undefined) ?? live
  )
}

/**
 * Why Revise cannot run, or `null` when it can. Splits BRP's `canRevise`:
 * no form template / not the live revision / a scoped reporter whose record
 * has not been returned to them. A user without generate permission is never
 * offered Revise, so that is not a reason here.
 */
export function reviseBlockReason(book: BookRead, ctx: ReviseContext): ReviseBlockReason | null {
  const current = currentVersionOf(book)
  const scopedWord = ctx.isScopedRole && !ctx.isInmateReport && (book.service_id === 'Report' || book.is_word_book)
  if (!scopedWord && (!current?.template_id || !current.has_fields)) return 'noTemplate'
  if (!ctx.canMutateCurrent) return 'notCurrent'
  if (ctx.isScopedRole && ctx.reporterAction !== 'correct-resubmit') return 'reporterLocked'
  return null
}

const REVISE_REASON_KEYS: Record<ReviseBlockReason, ReasonKey> = {
  noTemplate: 'books.reason.reviseNoTemplate',
  notCurrent: 'books.reason.reviseNotCurrent',
  reporterLocked: 'books.reason.reviseReporterLocked',
}

export function reviseReasonKey(reason: ReviseBlockReason | null): ReasonKey | null {
  return reason ? REVISE_REASON_KEYS[reason] : null
}

/** "2 days ago" / "3 hours ago" via Intl; older than 30 days falls back to a short date. */
export function relativeAgo(iso: string | null | undefined, now: number, locale: string): string {
  if (!iso) return ''
  const then = parseUtcMs(iso)
  if (Number.isNaN(then)) return ''
  const diff = then - now
  const abs = Math.abs(diff)
  const min = 60_000
  const hr = 60 * min
  const day = 24 * hr
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  if (abs < min) return rtf.format(0, 'minute')
  if (abs < hr) return rtf.format(Math.round(diff / min), 'minute')
  if (abs < day) return rtf.format(Math.round(diff / hr), 'hour')
  if (abs < 30 * day) return rtf.format(Math.round(diff / day), 'day')
  return new Date(then).toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric' })
}

// The step that decided the record: the LAST decided approver by step_order
// (in a branch → project chain the project manager gives final approval).
function decisionStep(
  steps: BookApprovalStepRead[],
  states: string[],
): BookApprovalStepRead | undefined {
  const decided = steps.filter((s) => states.includes(s.state))
  const approvers = decided.filter((s) => s.kind !== 'reviewer')
  const last = approvers.reduce<BookApprovalStepRead | undefined>(
    (acc, s) => (acc === undefined || s.step_order >= acc.step_order ? s : acc),
    undefined,
  )
  return last ?? decided[0]
}

function step(
  status: NextStep['status'],
  parts: Partial<Omit<NextStep, 'status' | 'secondary' | 'overflow'>> & {
    secondary?: ActionId[]
    overflow?: ActionId[]
  },
): NextStep {
  const { secondary = [], overflow = [], ...rest } = parts
  // Never render a dangling "by ·" / "· <date>": drop the clause whose var is missing.
  const { key, vars } = status
  let resolved: StatusKey = key
  if (key === 'approved') {
    resolved = !vars.name ? (vars.date ? 'approvedNoName' : 'approvedNoNameNoDate') : !vars.date ? 'approvedNoDate' : key
  } else if (key === 'pendingOther' || key === 'returned' || key === 'rejected' || key === 'wordActive') {
    if (!vars.name) resolved = `${key}NoName`
  }
  const nameless: NextStep['status'] = resolved === key ? status : { ...status, key: resolved }
  const out: NextStep = { status: nameless, secondary, overflow, ...rest }
  if (out.disabled && Object.keys(out.disabled).length === 0) delete out.disabled
  return out
}

/** Keeps the truthy entries of an `[id, include]` list, in order. */
function pick(entries: Array<[ActionId, boolean]>): ActionId[] {
  return entries.filter(([, include]) => include).map(([id]) => id)
}

/**
 * The next-step model. Delete is appended to every state's overflow whenever
 * the viewer may see it (and Change state under the admin capability), disabled with its reason (in flight, Word session),
 * so every surface (pane, Tools menu, More sheet) agrees from one place.
 */
export function recordNextStep(book: BookRead, ctx: NextStepContext): NextStep {
  const built = buildNextStep(book, ctx)
  // Change state (admin) is a Tools/More entry in every state, not only approved.
  const out =
    !ctx.isScopedRole &&
    ctx.canMutateCurrent &&
    book.can_write &&
    ctx.has('books.override_state') &&
    !built.overflow.includes('changeState')
      ? { ...built, overflow: [...built.overflow, 'changeState' as const] }
      : built
  const reason = deleteBlockReason(book, { has: ctx.has, isScopedRole: ctx.isScopedRole })
  if (reason === 'noCapability' || reason === 'restricted') return out
  const id: ActionId = isDeleteDraft(book) ? 'deleteDraft' : 'deleteRecord'
  if (out.overflow.includes(id)) return out
  const key = deleteReasonKey(reason)
  return {
    ...out,
    overflow: [...out.overflow, id],
    ...(key ? { disabled: { ...out.disabled, [id]: key } } : {}),
  }
}

function buildNextStep(book: BookRead, ctx: NextStepContext): NextStep {
  const state = book.approval_state
  const current = currentVersionOf(book)
  const steps: BookApprovalStepRead[] = current?.approval_steps ?? book.approval_steps ?? []
  const wordActive = book.edit_session?.state === 'active'
  const scoped = ctx.isScopedRole
  const scopedFleetLetter = scoped && isFleetLetter(book)
  const isInmateReport = ctx.isInmateReport === true
  const canEditScopedWord =
    scoped && ctx.canGenerate && ctx.reporterAction !== 'read-only' &&
    (isInmateReport || book.is_word_book || book.service_id === 'Report')
  const canAuthor = ctx.canEdit || canAuthorBook(book, ctx.has)
  const canApprove = ctx.has('books.approve')
  const canSubmitBook = ctx.has('books.submit') && book.can_write
  const canScan = ctx.has('documents.scan') && book.can_write
  const review = reportReviewOf(book)
  // Rebuild from current fleet data: the author's unsubmitted or returned letter
  // (`can_rebuild_vehicle_letter` carries the backend's state and author rule).
  const canRebuild =
    scopedFleetLetter && book.can_rebuild_vehicle_letter === true &&
    ctx.canMutateCurrent && ctx.has('vehicles.edit') && ctx.has('books.submit')

  // Gates mirrored from BookRecordPage so the model and the page agree.
  // A newly reserved Word draft has no revision until the first Finish.
  const canWord = book.can_write && book.access_scope === 'full' &&
    (ctx.canMutateCurrent || (!current && book.selected_version_id == null)) &&
    (scoped ? canEditScopedWord : canAuthor)
  const canSend =
    canSubmitBook &&
    ctx.canMutateCurrent &&
    !wordActive &&
    (scoped
      ? ctx.reporterAction === 'edit-submit' || ctx.reporterAction === 'correct-resubmit'
      : canSendForApproval(state, { canSubmitBook }, review))
  const canReroute = !scoped && ctx.canMutateCurrent && canSendForApproval('pending', { canSubmitBook })
  // Form-backed drafts reopen their template. Fleet Word papers reopen in
  // place; inmate Reports keep their existing dedicated Word action.
  const canContinue =
    book.can_write &&
    (!book.is_word_book || canEditScopedWord) &&
    !isInmateReport &&
    !scopedFleetLetter &&
    ctx.canGenerate &&
    ctx.canMutateCurrent &&
    (scoped ? ctx.reporterAction === 'edit-submit' : canAuthor)
  // The same template reason as Revise; "reporter locked" is moot here —
  // `canContinue` already requires the reporter's edit rights.
  const continueBlock = reviseBlockReason(book, ctx)
  const continueKey = continueBlock === 'reporterLocked' ? null : reviseReasonKey(continueBlock)
  const continueDisabled: Partial<Record<ActionId, ReasonKey>> =
    canContinue && continueKey ? { continueEditing: continueKey } : {}
  const canFileSigned =
    !scoped && ctx.canMutateCurrent && canFileSignedCopy(state, { canEdit: ctx.canEdit, canScan })
  const hasSignedCopy = state === 'approved' && Boolean(current?.signed_pdf_url)
  const canManageSignedPaper = book.can_write && hasSignedCopy && ctx.canEdit && ctx.canMutateCurrent && !scoped
  const canEmail = !scoped && canSendEmail(ctx.has)

  const emailDisabled: Partial<Record<ActionId, ReasonKey>> =
    canEmail && !ctx.hasDocument ? { email: 'books.reason.emailNoDoc' } : {}

  const deleteReason = deleteBlockReason(book, { has: ctx.has, isScopedRole: scoped })
  const deleteVisible = deleteReason !== 'noCapability' && deleteReason !== 'restricted'
  const deleteDisabledKey = deleteReasonKey(deleteReason)
  const deleteDisabled = (id: ActionId): Partial<Record<ActionId, ReasonKey>> =>
    deleteDisabledKey ? { [id]: deleteDisabledKey } : {}

  const language = ctx.locale.split('-')[0]
  const name = (s: BookApprovalStepRead | undefined): string =>
    pickEmployeeName({ name_en: s?.assignee_name ?? '', name_ar: s?.assignee_name_ar }, language) ||
    pickEmployeeName({ name_en: book.doc_manager_name ?? '', name_ar: book.doc_manager_name_ar }, language)

  // A voided record (discarded draft) is read-only; its ref stays in the register.
  if (book.voided_at) {
    return step({ key: 'voided', vars: {} }, { overflow: ['print'] })
  }

  // An active Word session owns the row in every state: Finish / Discard must
  // stay reachable after "Edit in Word (creates new version)" re-opens a
  // returned / rejected / approved record (backend leaves approval_state alone).
  if (wordActive && (canWord || state === 'none')) {
    return step(
      { key: 'wordActive', vars: { name: pickEmployeeName({ name_en: book.edit_session?.user_name ?? '', name_ar: book.edit_session?.user_name_ar }, language) } },
      canWord
        ? { primary: 'finishEditing', secondary: ['discardDraft'], overflow: ['print'] }
        : { overflow: ['print'] },
    )
  }

  // An advisory reviewer's pending step stays actionable whatever the aggregate
  // state (late feedback) — unless the same user is deciding the signer step.
  const deciding = state === 'pending' && ctx.isAssignee && canApprove
  if (ctx.isReviewer && !deciding && state !== 'none') {
    return step(
      { key: 'reviewMine', vars: {} },
      { primary: 'approveReviewed', secondary: ['requestChanges'], overflow: ['print'] },
    )
  }

  switch (state) {
    case 'none': {
      if (!ctx.hasDocument) {
        return step(
          { key: 'noDoc', vars: {} },
          {
            primary: canContinue ? 'continueEditing' : undefined,
            overflow: pick([['deleteDraft', deleteVisible]]),
            disabled: { ...continueDisabled, ...deleteDisabled('deleteDraft') },
          },
        )
      }
      return step(
        { key: 'draft', vars: {} },
        {
          primary: canSend ? 'sendForApproval' : canContinue ? 'continueEditing' : undefined,
          secondary: pick([
            ['rebuildVehicleLetter', canRebuild],
            ['continueEditing', canSend && canContinue],
          ]),
          overflow: pick([
            ['print', true],
            ['email', canEmail],
            ['addToPdf', book.can_write && ctx.canManageIncludedPapers],
            ['scanSigned', canFileSigned],
            ['deleteDraft', deleteVisible],
          ]),
          disabled: { ...continueDisabled, ...emailDisabled, ...deleteDisabled('deleteDraft') },
        },
      )
    }

    case 'pending': {
      const approver = approverStep(steps)
      const stage = approvalStageLabel(approver?.stage_label)
      if (deciding) {
        return step(
          { key: review ? 'reportReviewMine' : stage ? 'pendingStageMine' : 'pendingMine', vars: stage ? { stage } : {} },
          {
            primary: 'sign',
            decide: true,
            secondary: pick([
              ['forwardToBranch', book.can_forward_to_branch === true],
              ['returnForChanges', true],
              ['reject', true],
            ]),
            overflow: pick([
              ['markUp', true],
              ['reroute', canReroute],
              ['scanSigned', canFileSigned],
              ['print', true],
            ]),
          },
        )
      }
      const vars = { name: name(approver), ...(stage ? { stage } : {}), ago: relativeAgo(book.submitted_at, ctx.now, ctx.locale) }
      return step(
        review && vars.name
          ? { key: approver?.seen_at ? 'reportSeen' : 'reportPending', vars }
          : { key: stage ? 'pendingStageOther' : 'pendingOther', vars },
        {
          secondary: pick([['reroute', canReroute]]),
          overflow: pick([
            ['print', true],
            ['email', canEmail],
            ['scanSigned', canFileSigned],
          ]),
          disabled: emailDisabled,
        },
      )
    }

    case 'awaiting_scan':
      return step(
        { key: 'awaitingScan', vars: {} },
        {
          primary: canFileSigned ? 'scanSigned' : undefined,
          overflow: pick([
            ['print', true],
            ['email', canEmail],
          ]),
          disabled: emailDisabled,
        },
      )

    case 'approved': {
      const signer = decisionStep(steps, ['approved'])
      const unsent = review === 'unsent'
      const date = signer?.decided_at?.slice(0, 10) ?? ''
      return step(
        unsent
          ? { key: 'reportUnsent', vars: {} }
          : review === 'reviewed' && name(signer) && date
            ? { key: 'reportReviewed', vars: { name: name(signer), date } }
            : { key: 'approved', vars: { name: name(signer), date } },
        {
          primary: unsent && canSend ? 'sendForApproval' : hasSignedCopy ? 'downloadSigned' : undefined,
          secondary: pick([['downloadSigned', unsent && canSend && hasSignedCopy]]),
          overflow: pick([
            ['email', canEmail],
            ['print', true],
            ['adjustSignature', !scoped && book.can_write && ctx.canMutateCurrent && current?.document_id != null],
            ['replaceSigned', canManageSignedPaper],
            ['removeSigned', canManageSignedPaper],
            ['changeState', !scoped && book.can_write && ctx.canMutateCurrent && ctx.has('books.override_state')],
          ]),
          disabled: emailDisabled,
        },
      )
    }

    case 'returned':
    case 'rejected': {
      const decider = decisionStep(steps, [state])
      const reviseKey = reviseReasonKey(reviseBlockReason(book, ctx))
      const canRebuildReturned = state === 'returned' && canRebuild
      const canRevise = !scopedFleetLetter && book.can_write && ctx.canGenerate &&
        (scoped ? ctx.reporterAction === 'correct-resubmit' : canAuthor)
      const canResubmit = state === 'returned' && scoped && !scopedFleetLetter && !isInmateReport && canSend &&
        (book.service_id === 'General Book' || book.service_id === 'Report')
      return step(
        { key: state, vars: { name: name(decider) } },
        {
          quote: decider?.note?.trim() ? decider.note : undefined,
          primary: canRebuildReturned ? 'rebuildVehicleLetter' : canRevise ? 'revise' : canResubmit ? 'sendForApproval' : undefined,
          secondary: pick([['sendForApproval', canRevise && canResubmit]]),
          overflow: pick([
            ['print', true],
            ['deleteRecord', deleteVisible],
          ]),
          disabled: {
            ...(canRevise && reviseKey ? { revise: reviseKey } : {}),
            ...deleteDisabled('deleteRecord'),
          },
        },
      )
    }

    default:
      return step({ key: 'draft', vars: {} }, { overflow: ['print'] })
  }
}
