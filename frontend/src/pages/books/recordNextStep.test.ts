import { describe, expect, it } from 'vitest'

import type { BookApprovalStepRead, BookRead } from '@/lib/api'
import { approverStep } from '@/components/books/reviewers'

import {
  recordNextStep,
  relativeAgo,
  reviseBlockReason,
  reviseReasonKey,
  type NextStepContext,
} from './recordNextStep'

const NOW = Date.parse('2026-10-05T12:00:00Z')

const ADMIN_CAPS = [
  'books.edit',
  'books.submit',
  'books.approve',
  'books.delete',
  'books.delete_voided',
  'books.override_state',
  'documents.scan',
  'documents.generate',
  'ledger.view',
  'ledger.send',
]

function ctxOf(over: Partial<NextStepContext> = {}, caps: string[] = ADMIN_CAPS): NextStepContext {
  return {
    has: (cap) => caps.includes(cap),
    canEdit: caps.includes('books.edit'),
    canGenerate: caps.includes('documents.generate'),
    canMutateCurrent: true,
    isScopedRole: false,
    reporterAction: 'read-only',
    isAssignee: false,
    isReviewer: false,
    hasDocument: true,
    canManageIncludedPapers: true,
    now: NOW,
    locale: 'en',
    ...over,
  }
}

function stepOf(over: Partial<BookApprovalStepRead>): BookApprovalStepRead {
  return {
    id: 1,
    step_order: 1,
    stage_label: 'Manager',
    assignee_user_id: 7,
    state: 'pending',
    note: null,
    decided_at: null,
    kind: 'approver',
    assignee_name: 'Khalid',
    ...over,
  }
}

function bookOf(state: string, over: Record<string, unknown> = {}): BookRead {
  const { steps, signedPdfUrl, ...rest } = over as {
    steps?: BookApprovalStepRead[]
    signedPdfUrl?: string | null
  }
  return {
    id: 1,
    ref_number: 'HR-1',
    approval_state: state,
    access_scope: 'full',
    can_write: true,
    voided_at: null,
    edit_session: null,
    submitted_at: '2026-10-03T12:00:00',
    created_by_user_id: 7,
    versions: [
      {
        id: 10,
        version_no: 1,
        status: state,
        template_id: 'tpl',
        has_fields: true,
        document_id: 5,
        signed_pdf_url: signedPdfUrl ?? null,
        approval_steps: steps ?? [],
      },
    ],
    ...rest,
  } as unknown as BookRead
}

describe('recordNextStep — the author of the paper without books.edit', () => {
  const author = ctxOf({}, ['books.author', 'books.submit', 'documents.generate', 'documents.scan'])
  const own = { can_author: true }

  it('revises a returned paper and continues a draft, but never files or replaces a signed copy', () => {
    expect(recordNextStep(bookOf('returned', own), author).primary).toBe('revise')
    const draft = recordNextStep(bookOf('none', own), author)
    expect([draft.primary, ...draft.secondary, ...draft.overflow]).toContain('continueEditing')
    const signed = recordNextStep(bookOf('approved', { ...own, signedPdfUrl: '/x' }), author)
    const waiting = recordNextStep(bookOf('awaiting_scan', own), author)
    const offered = [draft, signed, waiting].flatMap((step) => [step.primary, ...step.secondary, ...step.overflow])
    for (const action of ['scanSigned', 'replaceSigned', 'removeSigned']) expect(offered).not.toContain(action)
  })

  it('offers no revision of a paper someone else wrote', () => {
    expect(recordNextStep(bookOf('returned', { can_author: false }), author).primary).toBeUndefined()
  })
})

describe('recordNextStep — screen-language names', () => {
  it('uses Arabic assignee, manager fallback and editor names, while English keeps English', () => {
    const assignee = bookOf('pending', { steps: [stepOf({ assignee_name: 'Khalid', assignee_name_ar: 'خالد' })] })
    const ar = ctxOf({ locale: 'ar-AE' })
    expect(recordNextStep(assignee, ar).status.vars.name).toBe('خالد')
    expect(recordNextStep(assignee, ctxOf()).status.vars.name).toBe('Khalid')
    const manager = bookOf('pending', {
      steps: [stepOf({ assignee_name: null })],
      doc_manager_name: 'Manager',
      doc_manager_name_ar: 'المدير',
    })
    expect(recordNextStep(manager, ar).status.vars.name).toBe('المدير')
    const editor = bookOf('none', {
      edit_session: { state: 'active', user_id: 3, user_name: 'Mariam', user_name_ar: 'مريم' },
    })
    expect(recordNextStep(editor, ar).status.vars.name).toBe('مريم')
    expect(recordNextStep(bookOf('pending', { steps: [stepOf({})] }), ar).status.vars.name).toBe('Khalid')
  })
})

describe('sequential approval stages', () => {
  const branch = stepOf({ id: 1, step_order: 0, stage_label: 'branch_manager', assignee_user_id: 8, assignee_name: 'Ali' })
  const project = stepOf({ id: 2, step_order: 1, stage_label: 'project_manager', assignee_user_id: 7 })

  it('selects the lowest unfinished approver independent of array order', () => {
    expect(approverStep([project, branch])).toBe(branch)
    expect(approverStep([{ ...branch, state: 'approved' }, project])).toBe(project)
    expect(approverStep([{ ...branch, state: 'approved' }, { ...project, state: 'approved' }])).toBeUndefined()
  })

  it('shows the active stage and advances to Project Manager after branch signing', () => {
    const pending = recordNextStep(bookOf('pending', { steps: [project, branch] }), ctxOf())
    expect(pending.status).toMatchObject({ key: 'pendingStageOther', vars: { stage: 'books.approval.branchManager', name: 'Ali' } })
    const next = bookOf('pending', { steps: [{ ...branch, state: 'approved' }, project] })
    expect(recordNextStep(next, ctxOf()).status).toMatchObject({ vars: { stage: 'books.approval.projectManager', name: 'Khalid' } })
    expect(recordNextStep(next, ctxOf({ locale: 'ar' })).status.vars.stage).toBe('books.approval.projectManager')
    expect(recordNextStep(next, ctxOf({ isAssignee: true })).status).toMatchObject({ key: 'pendingStageMine', vars: { stage: 'books.approval.projectManager' } })
  })

  it('names the project manager (final signer) once both stages approve', () => {
    const done = bookOf('approved', {
      signedPdfUrl: '/signed.pdf',
      steps: [
        { ...branch, state: 'approved', decided_at: '2026-09-20T08:00:00' },
        { ...project, state: 'approved', decided_at: '2026-09-22T09:00:00', assignee_name: 'Saeed' },
      ],
    })
    expect(recordNextStep(done, ctxOf()).status).toEqual({
      key: 'approved',
      vars: { name: 'Saeed', date: '2026-09-22' },
    })
  })

  it.each([undefined, 'future_stage'])('uses the generic pending status for unknown stage %s', (stage_label) => {
    const pending = recordNextStep(bookOf('pending', { steps: [stepOf({ stage_label })] }), ctxOf({ isAssignee: true }))
    expect(pending.status).toMatchObject({ key: 'pendingMine', vars: {} })
  })

  it('never skips a rejected or returned earlier stage', () => {
    for (const state of ['rejected', 'returned']) {
      expect(approverStep([{ ...branch, state }, project])?.id).toBe(branch.id)
    }
  })
})

describe('recordNextStep — Report review', () => {
  const report = (state: string, over: Record<string, unknown> = {}): BookRead =>
    bookOf(state, { service_id: 'Report', ref_number: 'REPORT-9', ...over })

  it('an unsent signed Report offers Send for review over the signed download', () => {
    const r = recordNextStep(report('approved', { signedPdfUrl: '/signed' }), ctxOf())
    expect(r.status.key).toBe('reportUnsent')
    expect(r.primary).toBe('sendForApproval')
    expect(r.secondary).toEqual(['downloadSigned'])
  })

  it('pending: the assignee reviews; others see whether it was seen', () => {
    const pending = stepOf({})
    expect(recordNextStep(report('pending', { steps: [pending] }), ctxOf({ isAssignee: true })).status.key)
      .toBe('reportReviewMine')
    expect(recordNextStep(report('pending', { steps: [pending] }), ctxOf()).status.key).toBe('reportPending')
    const seen = stepOf({ seen_at: '2026-10-04T08:00:00' })
    expect(recordNextStep(report('pending', { steps: [seen] }), ctxOf()).status).toEqual({
      key: 'reportSeen',
      vars: expect.objectContaining({ name: 'Khalid' }),
    })
  })

  it('reviewed: names the manager and can no longer be sent', () => {
    const done = stepOf({ state: 'approved', decided_at: '2026-10-04T09:00:00' })
    const r = recordNextStep(report('approved', { steps: [done], signedPdfUrl: '/signed' }), ctxOf())
    expect(r.status).toEqual({ key: 'reportReviewed', vars: { name: 'Khalid', date: '2026-10-04' } })
    expect(r.primary).toBe('downloadSigned')
  })
})

describe('recordNextStep rows', () => {
  it('draft: send is primary, continue is secondary, overflow lists the document tools', () => {
    const r = recordNextStep(bookOf('none'), ctxOf())
    expect(r.status.key).toBe('draft')
    expect(r.primary).toBe('sendForApproval')
    expect(r.secondary).toEqual(['continueEditing'])
    expect(r.overflow).toEqual(
      expect.arrayContaining(['print', 'email', 'addToPdf', 'deleteDraft']),
    )
    expect(r.decide).toBeUndefined()
  })

  it('draft without submit rights promotes continue editing', () => {
    const caps = ADMIN_CAPS.filter((c) => c !== 'books.submit')
    const r = recordNextStep(bookOf('none'), ctxOf({}, caps))
    expect(r.primary).toBe('continueEditing')
    expect(r.secondary).toEqual([])
  })

  it('draft that failed to render: noDoc, continue editing, delete draft only', () => {
    const r = recordNextStep(bookOf('none'), ctxOf({ hasDocument: false }))
    expect(r.status.key).toBe('noDoc')
    expect(r.primary).toBe('continueEditing')
    expect(r.secondary).toEqual([])
    expect(r.overflow).toEqual(['deleteDraft', 'changeState'])
  })

  it('does not grant Word session controls to an assigned approver without edit rights', () => {
    const book = bookOf('pending', { steps: [stepOf({})], edit_session: { state: 'active' } })
    const next = recordNextStep(book, ctxOf({ isAssignee: true }, ['books.approve']))
    expect(next.primary).not.toBe('finishEditing')
    expect(next.secondary).not.toContain('discardDraft')
  })

  it('draft + Word session: finish editing, discard, print; names the editor', () => {
    const book = bookOf('none', { edit_session: { state: 'active', user_id: 3, user_name: 'Mariam' } })
    const r = recordNextStep(book, ctxOf())
    expect(r.status).toEqual({ key: 'wordActive', vars: { name: 'Mariam' } })
    expect(r.primary).toBe('finishEditing')
    expect(r.secondary).toEqual(['discardDraft'])
    expect(r.overflow).toEqual(['print', 'changeState', 'deleteDraft'])
    expect(r.disabled).toEqual({ deleteDraft: 'books.reason.wordSession' })
  })

  it('pending, I sign: sign & approve is the decide primary', () => {
    const r = recordNextStep(bookOf('pending', { steps: [stepOf({})] }), ctxOf({ isAssignee: true }))
    expect(r.status.key).toBe('pendingMine')
    expect(r.primary).toBe('sign')
    expect(r.decide).toBe(true)
    expect(r.secondary).toEqual(['returnForChanges', 'reject'])
    expect(r.overflow).toEqual(['markUp', 'reroute', 'scanSigned', 'print', 'changeState', 'deleteRecord'])
    expect(r.disabled).toEqual({ deleteRecord: 'books.reason.inFlight' })
  })

  it('pending, not me: no primary, change approver is secondary, names the approver and the age', () => {
    const r = recordNextStep(bookOf('pending', { steps: [stepOf({ assignee_name: 'Ahmed' })] }), ctxOf())
    expect(r.status).toEqual({
      key: 'pendingOther',
      vars: { name: 'Ahmed', ago: '2 days ago' },
    })
    expect(r.primary).toBeUndefined()
    expect(r.secondary).toEqual(['reroute'])
    expect(r.overflow).toEqual(expect.arrayContaining(['print', 'email']))
  })

  it('pending, my review: approve as reviewed / request changes', () => {
    const book = bookOf('pending', {
      steps: [stepOf({}), stepOf({ id: 2, kind: 'reviewer', assignee_user_id: 9 })],
    })
    const r = recordNextStep(book, ctxOf({ isReviewer: true }))
    expect(r.status.key).toBe('reviewMine')
    expect(r.primary).toBe('approveReviewed')
    expect(r.secondary).toEqual(['requestChanges'])
    expect(r.overflow).toEqual(['print', 'changeState', 'deleteRecord'])
    expect(r.disabled).toEqual({ deleteRecord: 'books.reason.inFlight' })
  })

  it('a pending reviewer stays actionable after the signer decided', () => {
    const r = recordNextStep(bookOf('approved'), ctxOf({ isReviewer: true }))
    expect(r.status.key).toBe('reviewMine')
    expect(r.primary).toBe('approveReviewed')
  })

  it('awaiting scan: scan signed copy is the primary', () => {
    const r = recordNextStep(bookOf('awaiting_scan'), ctxOf())
    expect(r.status.key).toBe('awaitingScan')
    expect(r.primary).toBe('scanSigned')
    expect(r.secondary).toEqual([])
    expect(r.overflow).toEqual(['print', 'email', 'changeState', 'deleteRecord'])
    expect(r.disabled).toEqual({ deleteRecord: 'books.reason.inFlight' })
  })

  it('approved: download signed is the primary; the signer and date fill the status', () => {
    const book = bookOf('approved', {
      signedPdfUrl: '/signed.pdf',
      steps: [stepOf({ state: 'approved', decided_at: '2026-09-21T08:30:00', assignee_name: 'Khalid' })],
    })
    const r = recordNextStep(book, ctxOf())
    expect(r.status).toEqual({ key: 'approved', vars: { name: 'Khalid', date: '2026-09-21' } })
    expect(r.primary).toBe('downloadSigned')
    expect(r.secondary).toEqual([])
    expect(r.overflow).toEqual([
      'email',
      'print',
      'adjustSignature',
      'replaceSigned',
      'removeSigned',
      'changeState',
      'deleteRecord',
    ])
    expect(r.disabled).toEqual({ deleteRecord: 'books.reason.inFlight' })
  })

  it('approved without the admin override capability omits Change state', () => {
    const caps = ADMIN_CAPS.filter((c) => c !== 'books.override_state')
    const r = recordNextStep(bookOf('approved', { signedPdfUrl: '/s.pdf' }), ctxOf({}, caps))
    expect(r.overflow).not.toContain('changeState')
  })

  it('Continue editing is never offered for a Word-authored book or an inmate\'s own report', () => {
    const word = recordNextStep(bookOf('none', { is_word_book: true }), ctxOf())
    expect(word.primary).toBe('sendForApproval')
    expect(word.secondary).toEqual([])
    const noSubmit = ADMIN_CAPS.filter((c) => c !== 'books.submit')
    expect(recordNextStep(bookOf('none', { is_word_book: true }), ctxOf({}, noSubmit)).primary).toBeUndefined()
    const report = recordNextStep(
      bookOf('none', { ref_number: 'REPORT-1' }),
      ctxOf({ isScopedRole: true, isInmateReport: true, reporterAction: 'edit-submit' }, ['books.submit']),
    )
    expect(report.primary).toBe('sendForApproval')
    expect(report.secondary).toEqual([])
  })

  it('Continue editing carries the revise reason when the draft has no form template', () => {
    const book = bookOf('none', {
      versions: [{ id: 10, version_no: 1, status: 'none', template_id: null, has_fields: false }],
    })
    const r = recordNextStep(book, ctxOf())
    expect(r.secondary).toEqual(['continueEditing'])
    expect(r.disabled).toEqual({ continueEditing: 'books.reason.reviseNoTemplate' })
  })

  it('returned: revise & resubmit with the returner and the quoted note', () => {
    const book = bookOf('returned', {
      steps: [stepOf({ state: 'returned', note: 'Fix the dates.', assignee_name: 'Khalid' })],
    })
    const r = recordNextStep(book, ctxOf())
    expect(r.status).toEqual({ key: 'returned', vars: { name: 'Khalid' } })
    expect(r.quote).toBe('Fix the dates.')
    expect(r.primary).toBe('revise')
    expect(r.secondary).toEqual([])
    expect(r.overflow).toEqual(['print', 'deleteRecord', 'changeState'])
    expect(r.disabled).toBeUndefined()
  })

  it('rejected: same shape, rejected status', () => {
    const book = bookOf('rejected', {
      steps: [stepOf({ state: 'rejected', note: 'Frozen until Q1.' })],
    })
    const r = recordNextStep(book, ctxOf())
    expect(r.status.key).toBe('rejected')
    expect(r.quote).toBe('Frozen until Q1.')
    expect(r.primary).toBe('revise')
  })

  it('returned: Revise stays visible but disabled with the reason', () => {
    const book = bookOf('returned', {
      versions: [{ id: 10, version_no: 1, status: 'returned', template_id: null, has_fields: false }],
    })
    const r = recordNextStep(book, ctxOf())
    expect(r.primary).toBe('revise')
    expect(r.disabled).toEqual({ revise: 'books.reason.reviseNoTemplate' })
  })

  it('returned + active Word session: Finish / Discard are reachable (no stuck row)', () => {
    const book = bookOf('returned', { edit_session: { state: 'active', user_id: 3, user_name: 'Mariam' } })
    const r = recordNextStep(book, ctxOf())
    expect(r.status).toEqual({ key: 'wordActive', vars: { name: 'Mariam' } })
    expect(r.primary).toBe('finishEditing')
    expect(r.secondary).toEqual(['discardDraft'])
  })

  it('approved + active Word session (Edit in Word re-open): Finish / Discard are reachable', () => {
    const book = bookOf('approved', {
      signedPdfUrl: '/s.pdf',
      edit_session: { state: 'active', user_id: 3, user_name: 'Mariam' },
    })
    const r = recordNextStep(book, ctxOf())
    expect(r.status.key).toBe('wordActive')
    expect(r.primary).toBe('finishEditing')
    expect(r.secondary).toEqual(['discardDraft'])
  })

  it('an active Word session the user cannot mutate keeps the row for its state', () => {
    const book = bookOf('returned', { edit_session: { state: 'active', user_id: 3, user_name: 'Mariam' } })
    const r = recordNextStep(book, ctxOf({ canMutateCurrent: false }))
    expect(r.status.key).toBe('returnedNoName')
    expect(r.primary).not.toBe('finishEditing')
  })

  it('status sentences never dangle: no signing date / no editor name use their own variants', () => {
    const approved = bookOf('approved', {
      steps: [stepOf({ state: 'approved', decided_at: null, assignee_name: 'Khalid' })],
    })
    expect(recordNextStep(approved, ctxOf()).status).toEqual({
      key: 'approvedNoDate',
      vars: { name: 'Khalid', date: '' },
    })
    const anonymous = bookOf('approved', {
      doc_manager_name: null,
      steps: [stepOf({ state: 'approved', decided_at: null, assignee_name: null })],
    })
    expect(recordNextStep(anonymous, ctxOf()).status.key).toBe('approvedNoNameNoDate')
    const word = bookOf('none', { edit_session: { state: 'active', user_id: 3, user_name: null } })
    expect(recordNextStep(word, ctxOf()).status.key).toBe('wordActiveNoName')
  })

  it('Delete is hidden without books.delete', () => {
    const caps = ADMIN_CAPS.filter((c) => c !== 'books.delete')
    expect(recordNextStep(bookOf('none'), ctxOf({}, caps)).overflow).not.toContain('deleteDraft')
  })

  it('email without a document is disabled with its reason', () => {
    const r = recordNextStep(bookOf('awaiting_scan'), ctxOf({ hasDocument: false }))
    expect(r.overflow).toContain('email')
    expect(r.disabled).toEqual({
      email: 'books.reason.emailNoDoc',
      deleteRecord: 'books.reason.inFlight',
    })
  })

  it.each(['ledger.send', 'ledger.view'])('does not offer email without %s', (missing) => {
    const caps = ADMIN_CAPS.filter((cap) => cap !== missing)
    const r = recordNextStep(bookOf('awaiting_scan'), ctxOf({}, caps))
    expect(r.overflow).not.toContain('email')
  })

  it('inmate reporter drafting their own report: send primary, no staff tools', () => {
    const book = bookOf('none', { ref_number: 'REPORT-1' })
    const r = recordNextStep(
      book,
      ctxOf({ isScopedRole: true, reporterAction: 'edit-submit', canManageIncludedPapers: false }, ['books.submit']),
    )
    expect(r.primary).toBe('sendForApproval')
    expect(r.overflow).toEqual(['print'])
  })

  it('admin capability puts Change state in the overflow of every state; without it, absent', () => {
    const noCap = ADMIN_CAPS.filter((c) => c !== 'books.override_state')
    for (const state of ['none', 'pending'] as const) {
      const book = bookOf(state, { steps: [stepOf({})] })
      expect(recordNextStep(book, ctxOf()).overflow.filter((id) => id === 'changeState')).toHaveLength(1)
      expect(recordNextStep(book, ctxOf({}, noCap)).overflow).not.toContain('changeState')
    }
  })

  it('Delete is omitted when the viewer lacks books.delete', () => {
    const caps = ADMIN_CAPS.filter((c) => c !== 'books.delete')
    const r = recordNextStep(bookOf('pending', { steps: [stepOf({})] }), ctxOf({}, caps))
    expect(r.overflow).not.toContain('deleteRecord')
  })

  it('offers an admin Delete record without reopening the voided record for editing', () => {
    const r = recordNextStep(bookOf('none', { voided_at: '2026-10-01T00:00:00' }), ctxOf())
    expect(r.status.key).toBe('voided')
    expect(r.primary).toBeUndefined()
    expect(r.overflow).toEqual(['print', 'changeState', 'deleteRecord'])
    expect(r.disabled?.deleteRecord).toBeUndefined()
  })
})

describe('recordNextStep invariants', () => {
  it('has at most one primary and never repeats it as secondary or overflow', () => {
    const states = ['none', 'pending', 'awaiting_scan', 'approved', 'returned', 'rejected']
    const variants: Array<Partial<NextStepContext>> = [
      {},
      { isAssignee: true },
      { isReviewer: true },
      { hasDocument: false },
      { canMutateCurrent: false },
      { isScopedRole: true, reporterAction: 'correct-resubmit' },
    ]
    for (const state of states) {
      for (const variant of variants) {
        const r = recordNextStep(bookOf(state, { signedPdfUrl: '/s.pdf' }), ctxOf(variant))
        expect(typeof r.primary === 'string' || r.primary === undefined).toBe(true)
        if (r.primary) {
          expect(r.secondary).not.toContain(r.primary)
          expect(r.overflow).not.toContain(r.primary)
        }
        const all = [...r.secondary, ...r.overflow]
        expect(new Set(all).size).toBe(all.length)
      }
    }
  })
})

describe('reviseBlockReason', () => {
  const ok = ctxOf()
  const book = bookOf('returned')

  it('is null when nothing blocks', () => {
    expect(reviseBlockReason(book, ok)).toBeNull()
  })

  it('noTemplate without a template or fields', () => {
    const b = bookOf('returned', {
      versions: [{ id: 1, version_no: 1, status: 'returned', template_id: null, has_fields: false }],
    })
    expect(reviseBlockReason(b, ok)).toBe('noTemplate')
    const noFields = bookOf('returned', {
      versions: [{ id: 1, version_no: 1, status: 'returned', template_id: 't', has_fields: false }],
    })
    expect(reviseBlockReason(noFields, ok)).toBe('noTemplate')
  })

  it('is not offered at all without documents.generate', () => {
    const noGenerate = ctxOf({ canGenerate: false })
    const returned = recordNextStep(book, noGenerate)
    expect(returned.primary).not.toBe('revise')
    expect(returned.disabled?.revise).toBeUndefined()
    const draft = recordNextStep(bookOf('none'), noGenerate)
    expect([draft.primary, ...draft.secondary]).not.toContain('continueEditing')
    expect(draft.disabled?.continueEditing).toBeUndefined()
  })

  it('notCurrent when the live revision is not being viewed', () => {
    expect(reviseBlockReason(book, ctxOf({ canMutateCurrent: false }))).toBe('notCurrent')
  })

  it('reporterLocked for an inmate reporter until the record is returned to them', () => {
    expect(
      reviseBlockReason(book, ctxOf({ isScopedRole: true, reporterAction: 'read-only' })),
    ).toBe('reporterLocked')
    expect(
      reviseBlockReason(book, ctxOf({ isScopedRole: true, reporterAction: 'correct-resubmit' })),
    ).toBeNull()
  })

  it('reads the selected revision, not blindly the last one', () => {
    const b = bookOf('returned', {
      selected_version_id: 1,
      versions: [
        { id: 1, version_no: 1, status: 'returned', template_id: null, has_fields: false },
        { id: 2, version_no: 2, status: 'returned', template_id: 't', has_fields: true },
      ],
    })
    expect(reviseBlockReason(b, ok)).toBe('noTemplate')
  })

  it('maps to books.reason keys', () => {
    expect(reviseReasonKey('noTemplate')).toBe('books.reason.reviseNoTemplate')
    expect(reviseReasonKey('notCurrent')).toBe('books.reason.reviseNotCurrent')
    expect(reviseReasonKey('reporterLocked')).toBe('books.reason.reviseReporterLocked')
    expect(reviseReasonKey(null)).toBeNull()
  })
})

describe('relativeAgo', () => {
  it('formats days, hours and empty input', () => {
    expect(relativeAgo('2026-10-03T12:00:00', NOW, 'en')).toBe('2 days ago')
    expect(relativeAgo('2026-10-05T09:00:00Z', NOW, 'en')).toBe('3 hours ago')
    expect(relativeAgo(null, NOW, 'en')).toBe('')
  })
})

describe('recordNextStep — read-only recipients', () => {
  it.each(['none', 'pending', 'awaiting_scan', 'approved', 'returned', 'rejected'])(
    'keeps read tools but hides write actions in %s despite all capabilities',
    (state) => {
      const r = recordNextStep(bookOf(state, { can_write: false, signedPdfUrl: '/signed' }), ctxOf())
      const actions = [r.primary, ...r.secondary, ...r.overflow]
      expect(actions).not.toEqual(expect.arrayContaining([
        'sendForApproval', 'continueEditing', 'revise', 'scanSigned',
      ]))
      for (const action of actions) {
        expect(['print', 'email', 'downloadSigned', undefined]).toContain(action)
      }
      expect(r.overflow).toContain('print')
    },
  )

  it('does not offer Finish or Discard for another user’s active Word session', () => {
    const r = recordNextStep(bookOf('none', {
      can_write: false,
      edit_session: { state: 'active', user_id: 3, user_name: 'Mariam' },
    }), ctxOf())
    expect(r.primary).toBeUndefined()
    expect(r.secondary).toEqual([])
    expect(r.overflow).toEqual(['print'])
  })
})

describe('fleet reporter record workflow', () => {
  const fleetCaps = ['books.submit', 'documents.generate', 'vehicles.edit']
  const fleet = (reporterAction: NextStepContext['reporterAction']) =>
    ctxOf({ isScopedRole: true, reporterAction, canManageIncludedPapers: false }, fleetCaps)

  it('offers edit and submit on an own form draft without books.edit', () => {
    const next = recordNextStep(bookOf('none'), fleet('edit-submit'))
    expect(next.primary).toBe('sendForApproval')
    expect(next.secondary).toEqual(['continueEditing'])
    expect(next.overflow).toEqual(['print'])
  })

  it('offers correction for returned fleet Word papers without form fields', () => {
    const next = recordNextStep(bookOf('returned', {
      is_word_book: true, versions: [{ id: 10, version_no: 1, status: 'returned', has_fields: false }],
    }), fleet('correct-resubmit'))
    expect(next.primary).toBe('revise')
    expect(next.disabled?.revise).toBeUndefined()
  })

  it('offers no edit or submit actions for someone else’s paper', () => {
    for (const state of ['none', 'returned']) {
      const next = recordNextStep(bookOf(state), fleet('read-only'))
      expect(next.primary).toBeUndefined()
      expect(next.secondary).toEqual([])
    }
  })

  it.each([true, false])('includes Forward only for the line-manager flag %s', (can_forward_to_branch) => {
    const next = recordNextStep(bookOf('pending', { can_forward_to_branch }), ctxOf({ isAssignee: true }))
    expect(next.secondary.includes('forwardToBranch')).toBe(can_forward_to_branch)
  })

  it.each(['Vehicle Fines', 'Vehicle Accident Report', 'Vehicle Mileage Log'])('never links %s into a forbidden correction surface', (service_id) => {
    const draft = recordNextStep(bookOf('none', { service_id }), fleet('edit-submit'))
    expect(draft.primary).toBe('sendForApproval')
    expect(draft.secondary).toEqual([])
    const returned = recordNextStep(bookOf('returned', { service_id }), fleet('read-only'))
    expect(returned.primary).toBeUndefined()
    expect(returned.secondary).not.toContain('sendForApproval')
  })

  it.each([false, true])('offers Rebuild only when can_rebuild_vehicle_letter=%s and keeps the return note', (can_rebuild_vehicle_letter) => {
    const next = recordNextStep(bookOf('returned', {
      service_id: 'Vehicle Fines', can_rebuild_vehicle_letter,
      steps: [stepOf({ state: 'returned', note: 'Wrong amount.' })],
    }), fleet('read-only'))
    expect(next.primary).toBe(can_rebuild_vehicle_letter ? 'rebuildVehicleLetter' : undefined)
    expect(next.quote).toBe('Wrong amount.')
    expect(next.secondary).toEqual([])
  })

  it.each([false, true])('offers Rebuild beside Send on an unsubmitted letter when can_rebuild_vehicle_letter=%s', (can_rebuild_vehicle_letter) => {
    const next = recordNextStep(bookOf('none', { service_id: 'Vehicle Fines', can_rebuild_vehicle_letter }), fleet('edit-submit'))
    expect(next.primary).toBe('sendForApproval')
    expect(next.secondary).toEqual(can_rebuild_vehicle_letter ? ['rebuildVehicleLetter'] : [])
  })

  it('offers no as-is resubmission for a returned vehicle letter but keeps it for a returned General Book', () => {
    const letter = recordNextStep(bookOf('returned', { service_id: 'Vehicle Fines' }), fleet('read-only'))
    const general = recordNextStep(bookOf('returned', { service_id: 'General Book' }), fleet('correct-resubmit'))
    expect([letter.primary, ...letter.secondary]).not.toContain('sendForApproval')
    expect([general.primary, ...general.secondary]).toContain('sendForApproval')
  })

  it.each([false, true])('keeps direct Report resubmission fleet-only (inmate=%s)', (isInmateReport) => {
    const next = recordNextStep(bookOf('returned', { service_id: 'Report' }), ctxOf({
      isScopedRole: true, isInmateReport, reporterAction: 'correct-resubmit',
    }, fleetCaps))
    expect([next.primary, ...next.secondary].includes('sendForApproval')).toBe(!isInmateReport)
  })

  it.each(['vehicles.edit', 'books.submit'])('hides rebuilding without %s even when the flag is true', (denied) => {
    const next = recordNextStep(bookOf('returned', {
      service_id: 'Vehicle Fines', can_rebuild_vehicle_letter: true,
    }), ctxOf({ isScopedRole: true }, fleetCaps.filter((cap) => cap !== denied)))
    expect(next.primary).toBeUndefined()
  })
})
