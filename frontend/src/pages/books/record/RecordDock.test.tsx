/**
 * RecordDock — phone workflow bar + More sheet (record-polish plan S2).
 * Drives the dock with the real `recordNextStep`, so the per-state button sets
 * under test are the ones users get.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { BookApprovalStepRead, BookRead } from '@/lib/api'
import i18n from '@/lib/i18n'
import { recordNextStep, type NextStepContext } from '../recordNextStep'
import type { RecordActions, RecordCaps, RecordView } from './recordActions'
import { RecordDock } from './RecordDock'
import { RecordToolsMenu } from './RecordToolsMenu'

const { toastFn } = vi.hoisted(() => ({ toastFn: vi.fn() }))
vi.mock('@/lib/toast', () => ({
  toast: Object.assign(toastFn, { success: vi.fn(), error: vi.fn() }),
}))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 7, role: 'admin' } }) }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => ADMIN_CAPS.includes(cap) }),
}))

const ADMIN_CAPS = [
  'books.edit',
  'books.submit',
  'books.approve',
  'books.delete',
  'books.override_state',
  'documents.scan',
  'documents.generate',
]

const NOW = Date.parse('2026-10-05T12:00:00Z')

function stepOf(over: Partial<BookApprovalStepRead> = {}): BookApprovalStepRead {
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
  const { signedPdfUrl, steps, ...rest } = over as {
    signedPdfUrl?: string | null
    steps?: BookApprovalStepRead[]
  }
  return {
    id: 1,
    ref_number: 'HR-1',
    subject: 'Subject',
    approval_state: state,
    access_scope: 'full',
    can_write: true,
    voided_at: null,
    edit_session: null,
    submitted_at: '2026-10-03T12:00:00',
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

interface Setup {
  decider?: boolean
  caps?: string[]
  canMark?: boolean
  dockHidden?: boolean
  isMobile?: boolean
  isAr?: boolean
  wordTrigger?: boolean
  canManageSignedPaper?: boolean
  scoped?: boolean
  reporterAction?: NextStepContext['reporterAction']
}

function mount(book: BookRead, s: Setup = {}) {
  const capList = s.caps ?? ADMIN_CAPS
  const has = (cap: string): boolean => capList.includes(cap)
  const ctx: NextStepContext = {
    has,
    canEdit: has('books.edit'),
    canGenerate: has('documents.generate'),
    canMutateCurrent: true,
    isScopedRole: Boolean(s.scoped),
    reporterAction: s.reporterAction ?? 'read-only',
    isAssignee: Boolean(s.decider),
    isReviewer: false,
    hasDocument: true,
    canManageIncludedPapers: true,
    now: NOW,
    locale: 'en',
  }
  const nextStep = recordNextStep(book, ctx)
  const current = book.versions?.[0]
  const caps = {
    has,
    canEdit: ctx.canEdit,
    canMutateCurrent: true,
    isScopedRole: ctx.isScopedRole,
    isInmateReport: false,
    canOverrideState: has('books.override_state'),
    canManageRevisionAccess: false,
    canManageIncludedPapers: true,
    canManageSignedPaper: Boolean(s.canManageSignedPaper),
    canRevise: true,
    canMark: Boolean(s.canMark),
    showSendForApproval: true,
    showFileSigned: false,
  } as RecordCaps
  const view = {
    bookId: book.id,
    isMobile: s.isMobile ?? true,
    isAr: Boolean(s.isAr),
    state: book.approval_state,
    busy: false,
    current,
    nextStep,
    dockHidden: Boolean(s.dockHidden),
    recordHasPapers: true,
    emailingRecord: false,
    scanBusy: false,
    rebuildBusy: false,
    armed: false,
    wordReopenTrigger: s.wordTrigger
      ? { label: 'Edit in Word (creates a new version)', icon: null, disabled: true, onClick: vi.fn() }
      : null,
    adjustSigTrigger: null,
  } as unknown as RecordView
  const actions = {
    back: vi.fn(),
    openOverlay: vi.fn(),
    handleRevise: vi.fn(),
    requestSignConfirm: vi.fn(),
    openMobileDecision: vi.fn(),
    submitReport: vi.fn(),
    rebuildVehicleLetter: vi.fn(),
    emailViaOutlook: vi.fn(),
    requestDelete: vi.fn(),
    setUnfileOpen: vi.fn(),
    setArmedFor: vi.fn(),
    mobileDockSignRef: { current: null },
    fileSignedRef: { current: null },
    replaceSignedRef: { current: null },
  } as unknown as RecordActions
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <RecordDock book={book} caps={caps} view={view} actions={actions} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { actions, view }
}

const dockEl = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('[data-record-dock]')
  if (!el) throw new Error('dock not rendered')
  return el
}
const dockLabels = (): string[] =>
  Array.from(dockEl().children).map((c) => (c.textContent ?? '').trim())

describe('RecordDock', () => {
  beforeEach(async () => {
    toastFn.mockClear()
    await i18n.changeLanguage('en')
  })

  it('renders nothing off the phone', () => {
    mount(bookOf('none'), { isMobile: false })
    expect(document.querySelector('[data-record-dock]')).toBeNull()
  })

  it.each([
    ['draft', bookOf('none'), {}, ['More', 'Continue editing', 'Send for approval']],
    [
      'decide',
      bookOf('pending', { steps: [stepOf()] }),
      { decider: true },
      ['More', 'Return', 'Reject', 'Sign & approve'],
    ],
    [
      'awaiting a signed scan',
      bookOf('awaiting_scan'),
      {},
      ['More', 'Upload signed copy'],
    ],
    [
      'approved with a signed copy',
      bookOf('approved', { signedPdfUrl: '/signed.pdf', steps: [stepOf({ state: 'approved' })] }),
      {},
      ['More', 'Download signed PDF'],
    ],
    ['returned', bookOf('returned', { steps: [stepOf({ state: 'returned' })] }), {}, ['More', 'Revise & resubmit']],
    [
      'waiting on someone else',
      bookOf('pending', { steps: [stepOf({ assignee_user_id: 99 })] }),
      {},
      ['More', 'Change approver…'],
    ],
  ] as Array<[string, BookRead, Setup, string[]]>)(
    '%s: More first, the primary last',
    (_name, book, setup, expected) => {
      mount(book, setup)
      expect(dockLabels()).toEqual(expected)
    },
  )

  it('Word session: More first, labelled Finish editing and Discard draft…', () => {
    mount(bookOf('none', { edit_session: { state: 'active', user_name: 'Sara' } }))
    const dock = within(dockEl())
    expect(dockEl().firstElementChild).toHaveTextContent('More')
    expect(dock.getByRole('button', { name: 'Finish editing' })).toBeVisible()
    expect(dock.getByRole('button', { name: /Discard draft/ })).toBeVisible()
  })

  it.each(['returned', 'approved'])(
    'Word session re-opened on a %s record: Finish editing / Discard draft… are still on the dock',
    (state) => {
      mount(bookOf(state, { edit_session: { state: 'active', user_name: 'Sara' } }))
      const dock = within(dockEl())
      expect(dock.getByRole('button', { name: 'Finish editing' })).toBeVisible()
      expect(dock.getByRole('button', { name: /Discard draft/ })).toBeVisible()
    },
  )

  it('sets the document direction from the language', () => {
    mount(bookOf('none'), { isAr: true })
    expect(dockEl().parentElement).toHaveAttribute('dir', 'rtl')
  })

  it('the sign-area observer hides only the decide buttons, never More', () => {
    mount(bookOf('pending', { steps: [stepOf()] }), { decider: true, dockHidden: true })
    expect(screen.getByRole('button', { name: 'More' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Sign & approve' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull()
  })

  it('the decide buttons call the page handlers', async () => {
    const { actions } = mount(bookOf('pending', { steps: [stepOf()] }), { decider: true })
    const dock = within(dockEl())
    await userEvent.click(dock.getByRole('button', { name: 'Reject' }))
    expect(actions.openMobileDecision).toHaveBeenCalledWith('reject')
    await userEvent.click(dock.getByRole('button', { name: 'Sign & approve' }))
    expect(actions.requestSignConfirm).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('offers the line-manager handoff only when can_forward_to_branch=%s', async (canForward) => {
    const { actions } = mount(bookOf('pending', { steps: [stepOf()], can_forward_to_branch: canForward }), { decider: true })
    const dock = within(dockEl())
    expect(dock.getByRole('button', { name: canForward ? 'Approve and finish' : 'Sign & approve' })).toBeVisible()
    await userEvent.click(dock.getByRole('button', { name: 'More' }))
    const sheet = await screen.findByRole('dialog', { name: 'More' })
    const forward = within(sheet).queryByRole('button', { name: 'Forward to branch manager' })
    if (canForward) {
      expect(forward).toBeVisible()
      await userEvent.click(forward!)
      expect(actions.openOverlay).toHaveBeenCalledWith('forward-to-branch')
    } else {
      expect(forward).not.toBeInTheDocument()
    }
  })

  it.each([true, false])('offers Rebuild in the dock and More only for the rebuild flag %s', async (can_rebuild_vehicle_letter) => {
    const { actions } = mount(bookOf('returned', {
      service_id: 'Vehicle Fines', can_rebuild_vehicle_letter,
      original_creator_user_id: 7, steps: [stepOf({ state: 'returned', note: 'Wrong amount.' })],
    }), { scoped: true, caps: ['books.submit', 'vehicles.edit'] })
    const dock = within(dockEl())
    const rebuild = dock.queryByRole('button', { name: 'Rebuild letter' })
    expect(rebuild !== null).toBe(can_rebuild_vehicle_letter)
    expect(dock.queryByRole('button', { name: /Resubmit|Submit|Send for/ })).not.toBeInTheDocument()
    if (rebuild) {
      await userEvent.click(rebuild)
      expect(actions.rebuildVehicleLetter).toHaveBeenCalledOnce()
      expect(screen.getByText('Correct the fine or accident in the fleet hub first, then rebuild.')).toBeVisible()
    }
    await userEvent.click(dock.getByRole('button', { name: 'More' }))
    const more = within(await screen.findByRole('dialog', { name: 'More' }))
    expect(more.queryByRole('button', { name: /Rebuild letter/ }) !== null).toBe(can_rebuild_vehicle_letter)
  })

  it('offers Rebuild beside Submit on an unsubmitted letter, in the dock and More', async () => {
    const { actions } = mount(bookOf('none', {
      service_id: 'Vehicle Fines', can_rebuild_vehicle_letter: true, original_creator_user_id: 7,
    }), { scoped: true, reporterAction: 'edit-submit', caps: ['books.submit', 'vehicles.edit'] })
    const dock = within(dockEl())
    expect(dock.getByRole('button', { name: /Submit|Send for/ })).toBeVisible()
    await userEvent.click(dock.getByRole('button', { name: 'Rebuild letter' }))
    expect(actions.rebuildVehicleLetter).toHaveBeenCalledOnce()
    expect(screen.getByText('Correct the fine or accident in the fleet hub first, then rebuild.')).toBeVisible()
    await userEvent.click(dock.getByRole('button', { name: 'More' }))
    const more = within(await screen.findByRole('dialog', { name: 'More' }))
    expect(more.getByRole('button', { name: /Rebuild letter/ })).toBeVisible()
  })

  describe('More sheet', () => {
    it('opens from More with the Tools groups', async () => {
      mount(bookOf('none'))
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      const sheet = await screen.findByRole('dialog', { name: 'More' })
      expect(within(sheet).getByText('Document')).toBeVisible()
      expect(within(sheet).getByRole('button', { name: /Print/ })).toBeVisible()
      expect(within(sheet).getByText('Prints the paper you are viewing')).toBeVisible()
    })

    it('has Mark up for a decider only', async () => {
      const { actions } = mount(bookOf('pending', { steps: [stepOf()] }), { decider: true, canMark: true })
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      const sheet = await screen.findByRole('dialog')
      await userEvent.click(within(sheet).getByRole('button', { name: /Mark up/ }))
      expect(actions.setArmedFor).toHaveBeenCalledWith(1)
    })

    it('has no Mark up when the viewer is not deciding', async () => {
      mount(bookOf('none'), { canMark: true })
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      const sheet = await screen.findByRole('dialog')
      expect(within(sheet).queryByRole('button', { name: /Mark up/ })).toBeNull()
    })

    it('Delete is the last row for a draft: it hands off to the guarded requestDelete and schedules nothing itself', async () => {
      const { actions } = mount(bookOf('none'))
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      const sheet = await screen.findByRole('dialog')
      const rows = within(sheet).getAllByRole('button')
      const del = within(sheet).getByRole('button', { name: /Delete draft/ })
      expect(rows[rows.length - 1]).toBe(del)

      await userEvent.click(del)

      // The record page owns the confirm dialog and the deleteBlocked re-check.
      expect(actions.requestDelete).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('dialog', { name: /Delete record/ })).toBeNull()
      expect(actions.back).not.toHaveBeenCalled()
      expect(toastFn).not.toHaveBeenCalled()
    })

    it('shows why Delete is unavailable, as text, and does not act on it', async () => {
      const { actions } = mount(bookOf('pending', { steps: [stepOf()] }))
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      const sheet = await screen.findByRole('dialog')
      const del = within(sheet).getByRole('button', { name: /Delete record/ })
      expect(del).toHaveAttribute('aria-disabled', 'true')
      expect(within(sheet).getByText(/In-flight or signed records/)).toBeVisible()
      await userEvent.click(del)
      expect(screen.queryByRole('dialog', { name: /Delete record/ })).toBeNull()
      expect(actions.back).not.toHaveBeenCalled()
    })

    it('shows the Edit in Word reason inline on a phone', async () => {
      mount(bookOf('returned', { steps: [stepOf({ state: 'returned' })] }), { wordTrigger: true })
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      const sheet = await screen.findByRole('dialog')
      expect(
        within(sheet).getByText('Editing in Word needs a PC with Word installed'),
      ).toBeVisible()
      expect(within(sheet).getByRole('button', { name: /Edit in Word/ })).toHaveAttribute(
        'aria-disabled',
        'true',
      )
    })

    it.each(['ledger.send', 'ledger.view'])('omits Email via Outlook from the phone More sheet without %s', async (missing) => {
      const capList = [...ADMIN_CAPS, missing === 'ledger.send' ? 'ledger.view' : 'ledger.send']
      mount(bookOf('none'), { caps: capList })
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      const sheet = await screen.findByRole('dialog', { name: 'More' })
      expect(within(sheet).queryByRole('button', { name: /Email via Outlook/ })).toBeNull()
    })

    it('exposes the new record options in the phone More sheet and respects capability gates', async () => {
      const { actions } = mount(
        bookOf('none', {
          employee_id: 'G-10482',
          employee_name_snapshot: 'Ahmed',
          created_by_name: 'Fatima',
          created_by_g: 'G-20115',
        }),
        { caps: [...ADMIN_CAPS, 'books.view', 'books.ledger', 'employees.view'] },
      )
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      const sheet = await screen.findByRole('dialog', { name: 'More' })
      expect(within(sheet).getByRole('button', { name: 'Open in routing desk' })).toBeVisible()
      expect(within(sheet).getByRole('button', { name: /Employee profile/ })).toBeVisible()
      expect(within(sheet).getByRole('button', { name: /Author profile/ })).toBeVisible()
      expect(within(sheet).getByRole('button', { name: 'Track delivery…' })).toBeVisible()
      expect(within(sheet).getByRole('button', { name: 'View linked records…' })).toBeVisible()
      await userEvent.click(within(sheet).getByRole('button', { name: 'File in folder…' }))
      expect(actions.openOverlay).toHaveBeenCalledWith('folder')
    })

    it('routes Tools and phone sheet Send for approval to submitReport (not the submit overlay) for a scoped reporter', async () => {
      // A draft without a document does not put Send for approval on the primary bar,
      // so the item renders inside both Tools and the phone More sheet.
      const draftNoDoc = bookOf('none', {
        original_creator_user_id: 7,
        versions: [{ id: 10, version_no: 1, status: 'none', document_id: null, signed_pdf_url: null, approval_steps: [] }],
      })
      const capList = ['books.submit', 'books.view']
      const has = (cap: string): boolean => capList.includes(cap)
      const nextStep = recordNextStep(draftNoDoc, {
        has,
        canEdit: false,
        canGenerate: false,
        canMutateCurrent: true,
        isScopedRole: true,
        reporterAction: 'edit-submit',
        isAssignee: false,
        isReviewer: false,
        hasDocument: false,
        canManageIncludedPapers: false,
        now: NOW,
        locale: 'en',
      })
      const caps = {
        has,
        canEdit: false,
        canMutateCurrent: true,
        isScopedRole: true,
        isInmateReport: false,
        canOverrideState: false,
        canManageRevisionAccess: false,
        canManageIncludedPapers: false,
        canManageSignedPaper: false,
        canRevise: false,
        canMark: false,
        showSendForApproval: true,
        showFileSigned: false,
      } as RecordCaps
      const view = {
        bookId: draftNoDoc.id,
        isMobile: true,
        isAr: false,
        state: 'none',
        busy: false,
        current: draftNoDoc.versions?.[0],
        nextStep,
        dockHidden: false,
        recordHasPapers: false,
        emailingRecord: false,
        scanBusy: false,
        rebuildBusy: false,
        armed: false,
        wordReopenTrigger: null,
        adjustSigTrigger: null,
      } as unknown as RecordView
      const submitReport = vi.fn()
      const actions = {
        openOverlay: vi.fn(),
        submitReport,
        emailViaOutlook: vi.fn(),
        requestDelete: vi.fn(),
        setUnfileOpen: vi.fn(),
        setArmedFor: vi.fn(),
        pickSignedFile: vi.fn(),
        pickReplacementFile: vi.fn(),
        mobileDockSignRef: { current: null },
        fileSignedRef: { current: null },
        replaceSignedRef: { current: null },
      } as unknown as RecordActions
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <RecordToolsMenu book={draftNoDoc} caps={caps} view={view} actions={actions} />
            <RecordDock book={draftNoDoc} caps={caps} view={view} actions={actions} />
          </MemoryRouter>
        </QueryClientProvider>,
      )

      await userEvent.click(screen.getByRole('button', { name: 'Tools' }))
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Send for approval' }))
      expect(submitReport).toHaveBeenCalledWith(1)
      expect(actions.openOverlay).not.toHaveBeenCalledWith('submit')

      submitReport.mockClear()
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      const sheet = await screen.findByRole('dialog', { name: 'More' })
      await userEvent.click(within(sheet).getByRole('button', { name: 'Send for approval' }))
      expect(submitReport).toHaveBeenCalledWith(1)
      expect(actions.openOverlay).not.toHaveBeenCalledWith('submit')
    })
  })
})
