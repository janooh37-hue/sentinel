/** Unfinished Services forms, with the real draft storage. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, type RenderResult } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { UseFormReturn } from 'react-hook-form'

import type * as ApiModule from '@/lib/api'
import { api, ApiError, type JobStatusResponse, type SessionUser } from '@/lib/api'
import { AuthContext, type AuthContextValue } from '@/lib/authContext'
import { adoptDraftOwner, draftKeyFor, endDraftSession, saveDraft } from '@/lib/formDrafts'
import { toast } from '@/lib/toast'
import en from '@/locales/en.json'
import { ApplicationPage } from './ApplicationPage'

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listTemplates: vi.fn(),
      getSettings: vi.fn(),
      getTemplateFields: vi.fn(),
      generateDocument: vi.fn(),
      createWordBook: vi.fn(),
      getBook: vi.fn(),
      getBookVersionFields: vi.fn(),
      getFormPapers: async () => ({ protect_only: false, forms: {} }),
    },
  }
})
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ isLoading: false, has: () => true }) }))
vi.mock('@/lib/applicationFormSchema', () => ({ buildZodSchema: () => z.object({ subject: z.string().optional() }) }))
const controls = vi.hoisted((): { form?: UseFormReturn } => ({}))
vi.mock('@/components/application/TemplateForm', () => ({
  TemplateForm: ({ form, onClassificationChange }: {
    form: UseFormReturn
    onClassificationChange: (code: string) => void
  }) => {
    Object.assign(controls, { form })
    return (
      <>
        <label>Subject<input {...form.register('subject')} /></label>
        <button type="button" onClick={() => onClassificationChange('1/2')}>Set classification</button>
      </>
    )
  },
}))
vi.mock('@/components/application/AttachmentsBlock', () => ({ AttachmentsBlock: () => null }))
vi.mock('./EmployeeHeader', () => ({ EmployeeHeader: () => null }))
const jobs = vi.hoisted(() => new Map<string, (job: JobStatusResponse) => void>())
vi.mock('./JobStatus', () => ({
  JobStatus: ({ jobId, onDone }: { jobId: string; onDone: (job: JobStatusResponse) => void }) => {
    jobs.set(jobId, onDone)
    return null
  },
}))
vi.mock('@/lib/useKeyboardShortcuts', () => ({ useShortcutAction: vi.fn() }))
vi.mock('@/hooks/useEmailBasket', () => ({ useEmailBasket: () => ({ baskets: [] }) }))
vi.mock('@/components/books/SavedRecordActions', () => ({ SavedRecordActions: () => null }))

const EN_PAPER = 'Material Request Form'
const AR_PAPER = 'Material Request Form (Arabic)'

const OFFICER = { id: 7, role: 'operator', scoped_role: null } as SessionUser
const OTHER = { ...OFFICER, id: 8 }

const router: { go?: NavigateFunction } = {}
function Navigator(): null {
  Object.assign(router, { go: useNavigate() })
  return null
}

function tree(client: QueryClient, user: SessionUser, route: string): React.JSX.Element {
  return (
    <AuthContext.Provider value={{ user } as AuthContextValue}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[route]}>
          <Routes>
            <Route path="/services/:slug?" element={<ApplicationPage />} />
            <Route path="/books/:id/word" element={<div>Word session</div>} />
          </Routes>
          <Navigator />
        </MemoryRouter>
      </QueryClientProvider>
    </AuthContext.Provider>
  )
}

const newClient = (): QueryClient => new QueryClient({ defaultOptions: { queries: { retry: false } } })

function open(route = '/services/demo', user = OFFICER): RenderResult {
  return render(tree(newClient(), user, route))
}

const subject = (): Promise<HTMLElement> => screen.findByRole('textbox', { name: 'Subject' })
const stored = (template = 'Demo'): string | null => window.localStorage.getItem(draftKeyFor(template))
const pastAutosave = (): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, 500)))

beforeEach(() => {
  window.localStorage.clear()
  jobs.clear()
  adoptDraftOwner(OFFICER.id)
  vi.mocked(api.listTemplates).mockResolvedValue({
    items: [
      { id: 'Demo', name_en: 'Demo form', name_ar: 'نموذج', category: 'admin', notifies_employee: false },
      { id: 'General Book', name_en: 'General Book', name_ar: 'كتاب عام', category: 'admin', notifies_employee: false },
      { id: EN_PAPER, name_en: 'Material request', name_ar: 'طلب مواد', category: 'admin', notifies_employee: false },
      { id: AR_PAPER, name_en: 'Material request (Arabic)', name_ar: 'طلب مواد', category: 'admin', notifies_employee: false },
    ],
  } as never)
  vi.mocked(api.getSettings).mockResolvedValue({ sms_autosend_enabled: false } as never)
  vi.mocked(api.getTemplateFields).mockImplementation(async (id) => ({
    meta: {},
    needs_manager: false,
    needs_submitter: false,
    fields: id === 'General Book' ? [{ id: 'body', type: 'arabic_rich_full' }] : [{ id: 'subject', type: 'text' }],
    attachment_slots: [],
  }) as never)
  let job = 0
  vi.mocked(api.generateDocument).mockImplementation(async () => ({ job_id: `job-${++job}` }))
  vi.mocked(api.createWordBook).mockResolvedValue({ book_id: 99 } as never)
  vi.mocked(api.getBook).mockResolvedValue({ id: 50, ref_number: 'R/50', versions: [{ id: 1 }] } as never)
  vi.mocked(api.getBookVersionFields).mockResolvedValue({ fields: { subject: 'Filed text' } } as never)
})

afterEach(() => {
  endDraftSession()
  vi.clearAllMocks()
})

const storedSubject = (template?: string): unknown => JSON.parse(stored(template) ?? '{}').subject

const finishJob = (id: string, job: Partial<JobStatusResponse>): void => {
  act(() => jobs.get(id)?.({ job_id: id, documents: [{ role: 'primary' }], ...job } as JobStatusResponse))
}

async function preview(user: UserEvent): Promise<void> {
  const preview = screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!
  await user.click(preview)
  await waitFor(() => expect(jobs.has('job-1')).toBe(true))
  finishJob('job-1', { status: 'done' })
}

async function startSave(user: UserEvent): Promise<void> {
  await preview(user)
  await user.click(await screen.findByRole('button', { name: /^Save/ }))
  await waitFor(() => expect(jobs.has('job-2')).toBe(true))
}

/** Types on the English paper, then carries it to the Arabic one: both have a draft. */
async function fillBothPapers(user: UserEvent): Promise<void> {
  await user.type(await subject(), 'Gloves')
  await user.click(screen.getByRole('tab', { name: 'العربية' }))
  await waitFor(() => expect(screen.getByRole('tab', { name: 'العربية' })).toHaveAttribute('aria-selected', 'true'))
  await pastAutosave()
  expect(storedSubject(EN_PAPER)).toBe('Gloves')
  expect(storedSubject(AR_PAPER)).toBe('Gloves')
}

describe('ApplicationPage drafts', () => {
  it('restores what was typed and the record level after leaving Services at once', async () => {
    const user = userEvent.setup()
    const first = open()
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Level' }), 'personal')
    await user.type(await subject(), 'Gate report')
    expect(screen.queryByText('Draft restored')).not.toBeInTheDocument()
    first.unmount()

    open()

    expect(await subject()).toHaveValue('Gate report')
    expect(screen.getByRole('combobox', { name: 'Level' })).toHaveValue('personal')
    expect(screen.getByText('Draft restored')).toBeVisible()
  })

  it('discards a restored draft and does not bring it back', async () => {
    const user = userEvent.setup()
    const first = open()
    await user.type(await subject(), 'Gate report')
    first.unmount()
    const second = open()
    await user.type(await subject(), ' 2')

    await user.click(screen.getByRole('button', { name: 'Discard draft' }))

    expect(await subject()).toHaveValue('')
    expect(screen.queryByText('Draft restored')).not.toBeInTheDocument()
    await pastAutosave()
    second.unmount()
    expect(stored()).toBeNull()
  })

  it('gives another account a clean form and never files the text under it', async () => {
    const user = userEvent.setup()
    const client = newClient()
    const view = render(tree(client, OFFICER, '/services/demo'))
    await user.type(await subject(), 'Private note')

    act(() => adoptDraftOwner(OTHER.id))
    view.rerender(tree(client, OTHER, '/services/demo'))

    expect(await subject()).toHaveValue('')
    await pastAutosave()
    expect(stored()).toBeNull()
  })

  it('does not offer a document again once its save was accepted', async () => {
    const user = userEvent.setup()
    const view = open()
    await user.type(await subject(), 'Gate report')
    await pastAutosave()
    await startSave(user)

    view.unmount()

    expect(stored()).toBeNull()
  })

  it('keeps the draft when the save job fails', async () => {
    const user = userEvent.setup()
    const view = open()
    await user.type(await subject(), 'Gate report')
    await startSave(user)

    act(() => jobs.get('job-2')?.({ job_id: 'job-2', status: 'failed' } as JobStatusResponse))
    view.unmount()
    open()

    expect(await subject()).toHaveValue('Gate report')
  })

  it('does not bring back a book that went to Word inside the autosave delay', async () => {
    const user = userEvent.setup()
    open('/services/general_book')
    await user.click(await screen.findByRole('button', { name: 'Set classification' }))
    await user.type(await subject(), 'Letter')
    await pastAutosave()
    expect(storedSubject('General Book')).toBe('Letter')
    await user.type(await subject(), ' 2')

    await user.click(screen.getByRole('button', { name: en.application.startWord }))

    expect(await screen.findByText('Word session')).toBeVisible()
    await pastAutosave()
    expect(stored('General Book'), 'draft after the book went to Word').toBeNull()
  })

  it.each(['done', 'failed'] as const)('leaves an unrelated draft alone when a revision save is %s', async (status) => {
    saveDraft('Demo', { subject: 'Unrelated unfinished work' })
    const user = userEvent.setup()
    const view = open('/services/demo?revise=50')
    await waitFor(async () => expect(await subject()).toHaveValue('Filed text'))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Company form' }), 'GSSG')
    await startSave(user)
    finishJob('job-2', {
      status,
      book_id: 60,
      documents: [{ role: 'primary', document_id: 9, ref_number: 'R/60' }] as never,
    })
    // The form stays on screen; what is typed next still belongs to the record.
    await user.click(screen.getByRole('button', { name: en.application.tabs.fields }))
    await user.type(await subject(), ' more')
    await pastAutosave()
    view.unmount()

    expect(storedSubject(), 'unrelated draft after the revision').toBe('Unrelated unfinished work')
  })

  it('does not let a late Word hand-off remove the next account\u2019s draft', async () => {
    let finish = (): void => {}
    vi.mocked(api.createWordBook).mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({ book_id: 99 } as never)
    }))
    const user = userEvent.setup()
    const client = newClient()
    const view = render(tree(client, OFFICER, '/services/general_book'))
    await user.click(await screen.findByRole('button', { name: 'Set classification' }))
    await user.type(await subject(), 'Letter')
    await user.click(screen.getByRole('button', { name: en.application.startWord }))
    await waitFor(() => expect(api.createWordBook).toHaveBeenCalled())

    act(() => adoptDraftOwner(OTHER.id))
    view.rerender(tree(client, OTHER, '/services/general_book'))
    saveDraft('General Book', { subject: 'Eight' })
    await act(async () => finish())

    expect(storedSubject('General Book'), 'draft of the next account').toBe('Eight')
  })

  it('removes both papers when the request is saved', async () => {
    const user = userEvent.setup()
    const view = open('/services/material_request')
    await fillBothPapers(user)
    await startSave(user)
    finishJob('job-2', { status: 'done' })
    view.unmount()

    expect(stored(EN_PAPER), 'English paper after save').toBeNull()
    expect(stored(AR_PAPER), 'Arabic paper after save').toBeNull()
  })

  it('removes both papers when the draft is discarded', async () => {
    const user = userEvent.setup()
    const first = open('/services/material_request')
    await fillBothPapers(user)
    first.unmount()
    open('/services/material_request')

    await user.click(await screen.findByRole('button', { name: 'Discard draft' }))

    expect(stored(EN_PAPER), 'English paper after discard').toBeNull()
    expect(stored(AR_PAPER), 'Arabic paper after discard').toBeNull()
  })

  it('removes both papers on New form', async () => {
    const user = userEvent.setup()
    open('/services/material_request')
    await fillBothPapers(user)
    await preview(user)

    await user.click(await screen.findByRole('button', { name: en.application.newForm }))

    expect(stored(EN_PAPER), 'English paper after New form').toBeNull()
    expect(stored(AR_PAPER), 'Arabic paper after New form').toBeNull()
  })

  it('puts both papers back when the save job fails', async () => {
    const user = userEvent.setup()
    const view = open('/services/material_request')
    await fillBothPapers(user)
    await startSave(user)
    expect(stored(EN_PAPER)).toBeNull()

    finishJob('job-2', { status: 'failed' })
    view.unmount()

    expect(storedSubject(AR_PAPER), 'current paper after a failed job').toBe('Gloves')
    expect(storedSubject(EN_PAPER), 'other paper after a failed job').toBe('Gloves')
  })

  it('keeps the other paper\u2019s draft when an untouched form switches paper', async () => {
    saveDraft(AR_PAPER, { subject: 'Arabic work' })
    const user = userEvent.setup()
    open('/services/material_request')
    await subject()

    await user.click(screen.getByRole('tab', { name: 'العربية' }))

    await waitFor(async () => expect(await subject()).toHaveValue('Arabic work'))
    expect(screen.getByText('Draft restored')).toBeVisible()
    await pastAutosave()
    expect(storedSubject(AR_PAPER)).toBe('Arabic work')
  })

  it('stops a paper switch that another tab\u2019s sign-in overtook', async () => {
    let release = (): void => {}
    const fields = vi.mocked(api.getTemplateFields).getMockImplementation()!
    vi.mocked(api.getTemplateFields).mockImplementation(async (id) => {
      if (id === AR_PAPER) await new Promise<void>((resolve) => { release = resolve })
      return fields(id)
    })
    const user = userEvent.setup()
    open('/services/material_request')
    await user.type(await subject(), 'Private')
    await user.click(screen.getByRole('tab', { name: 'العربية' }))

    window.localStorage.setItem('gssg.draft-owner', String(OTHER.id))
    await act(async () => release())
    await pastAutosave()

    expect(screen.getByRole('tab', { name: 'English' }), 'paper after the account changed').toHaveAttribute('aria-selected', 'true')
    expect(stored(AR_PAPER)).toBeNull()
  })

  it('says which step to take when the server no longer has an upload', async () => {
    vi.mocked(api.createWordBook).mockRejectedValue(
      new ApiError(422, 'STAGED_ATTACHMENT_MISSING', "Staged attachment 'abc' is missing or expired"),
    )
    const user = userEvent.setup()
    open('/services/general_book')
    await user.click(await screen.findByRole('button', { name: 'Set classification' }))
    await user.type(await subject(), 'Letter')

    await user.click(screen.getByRole('button', { name: en.application.startWord }))

    expect(await screen.findByRole('alert')).toHaveTextContent(en.application.attachments.stagedMissing)
  })

  it('words the failed-save notice the same way for a purged upload', async () => {
    const error = vi.spyOn(toast, 'error')
    const user = userEvent.setup()
    open()
    await user.type(await subject(), 'Gate report')
    await startSave(user)

    finishJob('job-2', { status: 'failed', error_code: 'STAGED_ATTACHMENT_MISSING', error_message: 'raw' })

    expect(error).toHaveBeenCalledWith(
      en.application.toast.generateFailed,
      expect.objectContaining({ description: en.application.attachments.stagedMissing }),
    )
    error.mockRestore()
  })

  it.each(['filed', 'discarded'])('keeps work typed only on the other paper when this one is %s', async (end) => {
    const user = userEvent.setup()
    const arabic = open('/services/material_request')
    await subject()
    await user.click(screen.getByRole('tab', { name: 'العربية' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'العربية' })).toHaveAttribute('aria-selected', 'true'))
    await user.type(await subject(), 'Arabic work')
    arabic.unmount()

    const english = open('/services/material_request')
    await user.type(await subject(), 'Other request')
    if (end === 'filed') {
      await startSave(user)
      finishJob('job-2', { status: 'done' })
    } else {
      english.unmount()
      open('/services/material_request')
      await user.click(await screen.findByRole('button', { name: 'Discard draft' }))
    }

    expect(stored(EN_PAPER)).toBeNull()
    expect(storedSubject(AR_PAPER), 'the Arabic paper').toBe('Arabic work')
  })

  it('neither blanks nor ties a separate paper when the switch has nothing to put there', async () => {
    const file = { kind: 'staged', token: 'a'.repeat(32) + '.pdf', filename: 'x.pdf', size: 9 }
    saveDraft(AR_PAPER, { subject: 'Arabic subject', __attachments: { slots: {}, extras: [file] } })
    const user = userEvent.setup()
    const first = open('/services/material_request')
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Level' }), 'personal')
    await user.click(screen.getByRole('tab', { name: 'العربية' }))
    await waitFor(async () => expect(await subject()).toHaveValue('Arabic subject'))
    expect(JSON.parse(stored(AR_PAPER)!), 'the Arabic paper after the switch').toMatchObject({
      subject: 'Arabic subject', __confidentiality: 'personal', __attachments: { extras: [file] },
    })
    first.unmount()

    open('/services/material_request')
    await user.click(await screen.findByRole('button', { name: 'Discard draft' }))
    expect(stored(EN_PAPER)).toBeNull()
    expect(storedSubject(AR_PAPER), 'the Arabic paper after discarding the English one').toBe('Arabic subject')

    // Once text has crossed, clearing it crosses too.
    await user.type(await subject(), 'Gloves')
    await user.click(screen.getByRole('tab', { name: 'العربية' }))
    await waitFor(async () => expect(await subject()).toHaveValue('Gloves'))
    await user.clear(await subject())
    await user.click(screen.getByRole('tab', { name: 'English' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'English' })).toHaveAttribute('aria-selected', 'true'))
    expect(await subject(), 'the English paper after the clearing').toHaveValue('')
  })

  it('saves the change that reopens a filed form', async () => {
    const user = userEvent.setup()
    const view = open()
    await user.type(await subject(), 'Filed')
    await startSave(user)
    finishJob('job-2', { status: 'done' })
    await user.click(screen.getByRole('button', { name: en.application.tabs.fields }))
    await pastAutosave()
    expect(stored(), 'the filed form').toBeNull()

    await user.click(await subject())
    await user.paste(' second letter')
    view.unmount()

    expect(storedSubject()).toBe('Filed second letter')
  })

  it('does not write a record being revised over the form\u2019s unfinished draft', async () => {
    const user = userEvent.setup()
    // Seen once already, so the record's fields answer at once the second time.
    open('/services/demo?revise=50')
    await waitFor(async () => expect(await subject()).toHaveValue('Filed text'))
    act(() => { void router.go!('/services/demo') })
    await waitFor(async () => expect(await subject()).toHaveValue(''))
    await user.type(await subject(), 'My work')
    await pastAutosave()

    act(() => { void router.go!('/services/demo?revise=50') })
    await waitFor(async () => expect(await subject()).toHaveValue('Filed text'))
    await pastAutosave()

    expect(storedSubject()).toBe('My work')
  })

  it('saves what a control writes by itself only after the user has acted in the form', async () => {
    const user = userEvent.setup()
    open()
    await subject()

    act(() => controls.form!.setValue('subject', 'Before'))
    await pastAutosave()
    expect(stored(), 'before any action').toBeNull()

    await user.click(await subject())
    // A server answer arriving long after the click that asked for it.
    await pastAutosave()
    act(() => controls.form!.setValue('subject', 'After'))
    await pastAutosave()
    expect(storedSubject(), 'after an action').toBe('After')
  })
})
