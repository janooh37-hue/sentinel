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
import { openHqMaterialRequest } from '@/pages/assets/store/hqRequest'
import { ApplicationPage } from './ApplicationPage'
import type * as JobStatusModule from './JobStatus'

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
      getJob: vi.fn(),
      getEmployeeLookup: vi.fn(),
      getFormPapers: async () => ({ protect_only: false, forms: {} }),
    },
  }
})
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ isLoading: false, has: () => true }) }))
// Keeps unknown keys, so a payload shows everything the form holds.
vi.mock('@/lib/applicationFormSchema', () => ({ buildZodSchema: () => z.looseObject({ subject: z.string().optional() }) }))
const controls = vi.hoisted((): { form?: UseFormReturn } => ({}))
vi.mock('@/components/application/TemplateForm', () => ({
  TemplateForm: ({ form, schema, onClassificationChange }: {
    form: UseFormReturn
    schema: { fields: { id: string }[] }
    onClassificationChange: (code: string) => void
  }) => {
    Object.assign(controls, { form })
    return (
      <>
        <label>Subject<input {...form.register('subject')} /></label>
        {schema.fields.filter((field) => field.id === 'motivation' || field.id === 'reason').map((field) => (
          <label key={field.id}>{field.id}<input {...form.register(field.id)} /></label>
        ))}
        <button type="button" onClick={() => onClassificationChange('1/2')}>Set classification</button>
      </>
    )
  },
}))
vi.mock('@/components/application/AttachmentsBlock', () => ({ AttachmentsBlock: () => null }))
vi.mock('./EmployeeHeader', () => ({ EmployeeHeader: () => null }))
const jobs = vi.hoisted(() => Object.assign(new Map<string, (job: JobStatusResponse) => void>(), { polled: false }))
// A test ends jobs by hand, or lets the real component ask `api.getJob`.
vi.mock('./JobStatus', async (original) => {
  const { JobStatus } = await original<typeof JobStatusModule>()
  return {
    JobStatus: (props: Parameters<typeof JobStatus>[0]) => {
      if (jobs.polled) return <JobStatus {...props} />
      jobs.set(props.jobId, props.onDone!)
      return null
    },
  }
})
vi.mock('./DocPreview', () => ({ DocPreview: () => null }))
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
    // Each paper has one field the other lacks; `items` is shared and has no control here.
    fields: id === 'General Book' ? [{ id: 'body', type: 'arabic_rich_full' }]
      : id === EN_PAPER ? [{ id: 'subject', type: 'text' }, { id: 'items', type: 'items_table' }, { id: 'motivation', type: 'text' }]
      : id === AR_PAPER ? [{ id: 'subject', type: 'text' }, { id: 'items', type: 'items_table' }, { id: 'reason', type: 'text' }]
      : [{ id: 'subject', type: 'text' }],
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

type Paper = 'English' | 'العربية'
const otherThan = (paper: Paper): Paper => (paper === 'English' ? 'العربية' : 'English')
const routeOf = (paper: Paper): string =>
  paper === 'English' ? '/services/material_request?paper=en' : '/services/material_request_arabic'
const box = (name: string): Promise<HTMLElement> => screen.findByRole('textbox', { name })
const shared = (): Record<string, unknown> => JSON.parse(stored(EN_PAPER) ?? '{}')

async function switchTo(user: UserEvent, paper: Paper): Promise<void> {
  await user.click(screen.getByRole('tab', { name: paper }))
  await waitFor(() => expect(screen.getByRole('tab', { name: paper })).toHaveAttribute('aria-selected', 'true'))
  await box(paper === 'English' ? 'motivation' : 'reason')
}

/** Text in the shared field and in each paper's own, ending on the Arabic paper. */
async function fillBothPapers(user: UserEvent): Promise<void> {
  await user.type(await subject(), 'Gloves')
  await user.type(await box('motivation'), 'Stock')
  await switchTo(user, 'العربية')
  await user.type(await box('reason'), 'Shortage')
  await pastAutosave()
  expect(shared()).toMatchObject({ subject: 'Gloves', motivation: 'Stock', reason: 'Shortage' })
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

  it.each([
    ['closed or reloaded', () => window.dispatchEvent(new Event('pagehide'))],
    ['hidden', () => {
      const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      hidden.mockRestore()
    }],
  ])('writes the last words at once when the page is %s', async (_case, leave) => {
    const user = userEvent.setup()
    open()
    await user.type(await subject(), 'Gate report')

    // No React cleanup runs for either, and nothing waits out the delay.
    act(() => { leave() })

    expect(storedSubject()).toBe('Gate report')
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

  it('keeps the draft when the save job fails', async () => {
    const user = userEvent.setup()
    const view = open()
    await user.type(await subject(), 'Gate report')
    await startSave(user)
    expect(storedSubject(), 'while the job runs').toBe('Gate report')

    finishJob('job-2', { status: 'failed' })
    expect(stored()).not.toContain('job-2')
    view.unmount()
    open()

    expect(await subject()).toHaveValue('Gate report')
    expect(screen.getByText('Draft restored')).toBeVisible()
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

  // The form is disabled while a request waits, so newer text means a return.
  it.each(['Word start', 'submit'])('keeps text typed after returning while %s waits', async (request) => {
    let answer = (): void => {}
    const late = <T,>(value: T) => (): Promise<T> => new Promise((resolve) => { answer = () => resolve(value) })
    vi.mocked(api.createWordBook).mockImplementation(late({ book_id: 99 } as never))
    const user = userEvent.setup()
    const route = request === 'Word start' ? '/services/general_book' : '/services/demo'
    const template = request === 'Word start' ? 'General Book' : 'Demo'
    const view = open(route)
    if (request === 'Word start') {
      await user.click(await screen.findByRole('button', { name: 'Set classification' }))
      await user.type(await subject(), 'Sent text')
      await user.click(screen.getByRole('button', { name: en.application.startWord }))
      await waitFor(() => expect(api.createWordBook).toHaveBeenCalled())
    } else {
      await user.type(await subject(), 'Sent text')
      await preview(user)
      vi.mocked(api.generateDocument).mockImplementationOnce(late({ job_id: 'job-2' }))
      await user.click(await screen.findByRole('button', { name: /^Save/ }))
      await waitFor(() => expect(api.generateDocument).toHaveBeenCalledTimes(2))
    }
    view.unmount()
    open(route)
    await user.type(await subject(), ' and more')
    await pastAutosave()

    await act(async () => answer())

    expect(storedSubject(template)).toBe('Sent text and more')
  })

  it('keeps words typed just before going forward to a revision', async () => {
    const user = userEvent.setup()
    open()
    await subject()
    act(() => { void router.go!('/services/demo?revise=50') })
    await waitFor(async () => expect(await subject()).toHaveValue('Filed text'))
    act(() => { void router.go!(-1) })
    await waitFor(async () => expect(await subject()).toHaveValue(''))
    await user.type(await subject(), 'Typed')

    act(() => { void router.go!(1) })

    await waitFor(async () => expect(await subject()).toHaveValue('Filed text'))
    await pastAutosave()
    expect(storedSubject()).toBe('Typed')
  })

  it('keeps words still waiting to be written when the fields are read again', async () => {
    const user = userEvent.setup()
    const client = newClient()
    const view = render(tree(client, OFFICER, '/services/demo'))
    await user.type(await subject(), 'Typed')
    vi.mocked(api.getTemplateFields).mockImplementation(() => new Promise(() => {}))

    await act(async () => { void client.resetQueries({ queryKey: ['template-fields'] }) })
    await pastAutosave()
    view.unmount()

    expect(storedSubject()).toBe('Typed')
  })

  it('does not file a preview that a value moved past as it became ready', async () => {
    const user = userEvent.setup()
    open()
    await user.type(await subject(), 'Sent text')
    await user.click(screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!)
    await waitFor(() => expect(jobs.has('job-1')).toBe(true))
    // Both land before the page has taken in that the preview is ready.
    act(() => {
      finishJob('job-1', { status: 'done' })
      controls.form!.setValue('subject', 'Sent text, and a late value')
    })

    await user.click(await screen.findByRole('button', { name: /^Save/ }))

    expect(api.generateDocument, 'Save of the outdated preview').toHaveBeenCalledTimes(1)
    expect(screen.getByText(en.application.previewChanged)).toBeVisible()
  })

  it('keeps the preview on screen when a value arrives while Save is running', async () => {
    const user = userEvent.setup()
    open()
    await user.type(await subject(), 'Sent text')
    await preview(user)
    vi.mocked(api.generateDocument).mockImplementationOnce(() => new Promise(() => {}))
    await user.click(await screen.findByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(api.generateDocument).toHaveBeenCalledTimes(2))

    act(() => controls.form!.setValue('subject', 'Sent text, and a late value'))

    expect(screen.queryByText(en.application.previewChanged), 'preview retired mid-Save').not.toBeInTheDocument()
  })

  it('takes Save away when a value arrived while a failed Save waited', async () => {
    const user = userEvent.setup()
    open()
    await user.type(await subject(), 'Sent text')
    await preview(user)
    let refuse = (): void => {}
    vi.mocked(api.generateDocument).mockImplementationOnce(() => new Promise((_resolve, reject) => {
      refuse = () => reject(new ApiError(503, 'HTTP_503', 'Unavailable'))
    }))
    await user.click(await screen.findByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(api.generateDocument).toHaveBeenCalledTimes(2))

    act(() => controls.form!.setValue('subject', 'Sent text, and a late value'))
    await act(async () => refuse())

    expect(screen.queryByRole('button', { name: /^Save/ })).not.toBeInTheDocument()
    expect(screen.getByText(en.application.previewChanged)).toBeVisible()
  })

  it('removes what was sent, not what the form has written since', async () => {
    const user = userEvent.setup()
    open()
    await user.type(await subject(), 'Sent text')
    await preview(user)
    let accept = (): void => {}
    vi.mocked(api.generateDocument).mockImplementationOnce(() => new Promise((resolve) => {
      accept = () => resolve({ job_id: 'job-2' })
    }))
    await user.click(await screen.findByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(api.generateDocument).toHaveBeenCalledTimes(2))

    // A late server answer fills a value while the same form waits.
    act(() => controls.form!.setValue('subject', 'Sent text, and a late value'))
    await pastAutosave()
    await act(async () => accept())

    expect(storedSubject()).toBe('Sent text, and a late value')
  })

  it.each(['done', 'failed'] as const)('leaves a draft written since an accepted save alone when the job is %s', async (status) => {
    const user = userEvent.setup()
    open()
    await user.type(await subject(), 'Sent text')
    await startSave(user)
    // Another tab starts the next document while this one is being made.
    saveDraft('Demo', { subject: 'Next document' })

    finishJob('job-2', { status })

    expect(storedSubject()).toBe('Next document')
  })

  it.each(['Discard draft', en.application.newForm])('%s removes only the text this form holds', async (action) => {
    const user = userEvent.setup()
    const first = open()
    await user.type(await subject(), 'Mine')
    first.unmount()
    open()
    await screen.findByText('Draft restored')
    if (action === en.application.newForm) await preview(user)
    // Another tab has written something newer for this form since.
    saveDraft('Demo', { subject: 'Newer elsewhere' })

    await user.click(await screen.findByRole('button', { name: action }))

    expect(storedSubject()).toBe('Newer elsewhere')
  })

  it.each(['English', 'العربية'] as const)('shows the newer text on both papers after leaving and returning, begun on %s', async (first) => {
    const user = userEvent.setup()
    const view = open(routeOf(first))
    await user.type(await subject(), 'Old')
    await switchTo(user, otherThan(first))
    expect(await subject()).toHaveValue('Old')
    await user.clear(await subject())
    await user.type(await subject(), 'New')
    view.unmount()

    open(routeOf(first))
    expect(await subject(), 'on returning').toHaveValue('New')
    expect(screen.getByText('Draft restored')).toBeVisible()
    await switchTo(user, otherThan(first))
    expect(await subject(), 'on the other paper').toHaveValue('New')
    await switchTo(user, first)
    expect(await subject(), 'back again').toHaveValue('New')
    expect(stored(AR_PAPER), 'a second draft').toBeNull()
  })

  it('keeps a shared field cleared on the other paper', async () => {
    const user = userEvent.setup()
    const view = open(routeOf('English'))
    await user.type(await subject(), 'Gloves')
    await switchTo(user, 'العربية')
    await user.clear(await subject())
    await switchTo(user, 'English')
    expect(await subject()).toHaveValue('')
    view.unmount()

    open(routeOf('العربية'))
    expect(await subject(), 'after leaving').toHaveValue('')
  })

  it('carries each paper\u2019s own field round trip and never sends it from the other', async () => {
    const user = userEvent.setup()
    const view = open(routeOf('English'))
    await fillBothPapers(user)
    const sent = (): unknown => vi.mocked(api.generateDocument).mock.calls.at(-1)![0].fields

    await preview(user)
    expect(sent(), 'from the Arabic paper').toEqual({ subject: 'Gloves', reason: 'Shortage' })
    await user.click(screen.getByRole('button', { name: en.application.tabs.fields }))
    await switchTo(user, 'English')
    expect(await box('motivation')).toHaveValue('Stock')
    await user.clear(await box('motivation'))
    await switchTo(user, 'العربية')
    expect(await box('reason')).toHaveValue('Shortage')
    view.unmount()

    open(routeOf('English'))
    expect(await box('motivation'), 'a cleared own field').toHaveValue('')
    await user.click(screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!)
    await waitFor(() => expect(api.generateDocument).toHaveBeenCalledTimes(2))
    expect(sent(), 'from the English paper').toEqual({ subject: 'Gloves', motivation: '' })
    expect(shared().reason).toBe('Shortage')
  })

  it.each([
    ['filed', 'English'], ['filed', 'العربية'], ['discarded', 'English'], ['discarded', 'العربية'],
  ] as const)('removes the one draft when it is %s from the %s paper', async (end, paper) => {
    const user = userEvent.setup()
    const first = open(routeOf('English'))
    await fillBothPapers(user)
    first.unmount()
    const view = open(routeOf(paper))
    await screen.findByText('Draft restored')

    if (end === 'filed') {
      await startSave(user)
      finishJob('job-2', { status: 'done' })
    } else {
      await user.click(screen.getByRole('button', { name: 'Discard draft' }))
    }
    await pastAutosave()
    view.unmount()

    expect(stored(EN_PAPER)).toBeNull()
    expect(stored(AR_PAPER)).toBeNull()
  })

  it('removes the one draft on New form', async () => {
    const user = userEvent.setup()
    open(routeOf('English'))
    await fillBothPapers(user)
    await preview(user)

    await user.click(await screen.findByRole('button', { name: en.application.newForm }))

    expect(stored(EN_PAPER)).toBeNull()
  })

  it('keeps the whole draft when the save job fails', async () => {
    const user = userEvent.setup()
    const view = open(routeOf('English'))
    await fillBothPapers(user)
    await startSave(user)

    finishJob('job-2', { status: 'failed' })
    view.unmount()

    expect(shared()).toMatchObject({ subject: 'Gloves', motivation: 'Stock', reason: 'Shortage' })
  })

  it.each(['no draft', 'another employee\u2019s draft'])('writes nothing when an untouched form switches paper, with %s', async (state) => {
    if (state !== 'no draft') saveDraft(EN_PAPER, { subject: 'Theirs', __employeeId: 'G1' })
    const before = stored(EN_PAPER)
    const user = userEvent.setup()
    const view = open(routeOf('English'))
    await subject()

    await switchTo(user, 'العربية')
    await switchTo(user, 'English')
    await pastAutosave()
    view.unmount()

    expect(stored(EN_PAPER)).toBe(before)
    expect(stored(AR_PAPER)).toBeNull()
  })

  it('opens the Store\u2019s HQ request on the English paper', async () => {
    const user = userEvent.setup()
    open()
    await subject()

    act(() => openHqMaterialRequest(router.go!, [{ code: 'C1', description: 'Gloves', unit: 'box', qty: 2 }]))

    await box('motivation')
    expect(screen.getByRole('tab', { name: 'English' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByText('Draft restored')).not.toBeInTheDocument()
    await switchTo(user, 'العربية')
    await preview(user)
    expect(vi.mocked(api.generateDocument).mock.calls[0]![0].fields).toMatchObject({
      items: [{ code: 'C1', description: 'Gloves', qty: '2' }],
    })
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
    // Something empty reported, as the editor does: nothing changed since that action.
    act(() => controls.form!.setValue('untouched', ''))
    await pastAutosave()
    expect(stored(), 'nothing changed since the action').toBeNull()

    // A server answer arriving long after the click that asked for it.
    act(() => controls.form!.setValue('subject', 'After'))
    await pastAutosave()
    expect(storedSubject(), 'after an action').toBe('After')
  })
})

describe('ApplicationPage drafts a Save job still holds', () => {
  /** What `GET /jobs/{id}` answers. */
  const server = new Map<string, JobStatusResponse['status'] | Error>()

  beforeEach(() => {
    jobs.polled = true
    server.clear()
    server.set('job-1', 'done').set('job-2', 'running')
    vi.mocked(api.getJob).mockImplementation(async (id) => {
      const status = server.get(id)!
      if (status instanceof Error) throw status
      return { job_id: id, status, documents: [{ role: 'primary' }] } as JobStatusResponse
    })
  })

  afterEach(() => {
    jobs.polled = false
  })

  /** Files a form and leaves Services while its job still runs. */
  async function saveAndLeave(route = '/services/demo'): Promise<void> {
    const user = userEvent.setup()
    const view = open(route)
    await user.type(await subject(), 'Gate report')
    await pastAutosave()
    await user.click(screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!)
    await user.click(await screen.findByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(api.getJob).toHaveBeenCalledWith('job-2'))
    view.unmount()
    vi.mocked(api.getJob).mockClear()
  }

  /** The job can take a few polls to answer, or to be given up on. */
  const answered = (): Promise<HTMLElement> => screen.findByRole('textbox', { name: 'Subject' }, { timeout: 5000 })
  /** The field is drawn just before the draft is put in it. */
  const answeredWith = (value: string): Promise<HTMLElement> => waitFor(() => {
    const field = screen.getByRole('textbox', { name: 'Subject' })
    expect(field).toHaveValue(value)
    return field
  }, { timeout: 5000 })

  it.each(['failed', 'done'] as const)('asks before offering a form whose job has %s since it was left', async (status) => {
    await saveAndLeave()
    server.set('job-2', status)

    open()

    await answeredWith(status === 'failed' ? 'Gate report' : '')
    expect(api.getJob).toHaveBeenCalledWith('job-2')
    if (status === 'failed') {
      expect(screen.getByText('Draft restored')).toBeVisible()
      expect(stored()).not.toContain('job-2')
    } else {
      await pastAutosave()
      expect(stored()).toBeNull()
    }
  })

  it.each(['failed', 'done'] as const)('holds the form back while the job runs, until it is %s', async (status) => {
    await saveAndLeave()

    open()
    await waitFor(() => expect(api.getJob).toHaveBeenCalledWith('job-2'))
    await pastAutosave()
    expect(screen.queryByRole('textbox', { name: 'Subject' }), 'a second filing').not.toBeInTheDocument()
    expect(screen.getByText(en.common.loading)).toBeVisible()
    server.set('job-2', status)

    await answeredWith(status === 'failed' ? 'Gate report' : '')
  })

  it.each([
    ['the server no longer knows the job', new ApiError(404, 'JOB_NOT_FOUND', 'gone')],
    ['the request is refused', new ApiError(403, 'FORBIDDEN', 'no')],
    ['the network is down', new TypeError('Failed to fetch')],
  ])('offers the form with a warning when %s', async (_case, answer) => {
    await saveAndLeave()
    server.set('job-2', answer)

    const view = open()

    await answeredWith('Gate report')
    expect(screen.getByText(en.application.draft.maybeSaved)).toBeVisible()
    // Looking at it settles nothing: the next visit asks again.
    await pastAutosave()
    view.unmount()
    server.set('job-2', 'done')
    open()
    expect(await answered()).toHaveValue('')
  }, 15_000)

  it.each(['failed', 'done'] as const)('leaves newer text alone when the job is %s', async (status) => {
    await saveAndLeave()
    open()
    await waitFor(() => expect(api.getJob).toHaveBeenCalledWith('job-2'))
    // Another tab starts the next document.
    saveDraft('Demo', { subject: 'Next document' })
    server.set('job-2', status)

    await answeredWith('Next document')
    expect(storedSubject()).toBe('Next document')
    expect(screen.queryByText(en.application.draft.maybeSaved)).not.toBeInTheDocument()
  })

  /** Types a form and asks to Save it; `commit` is how the server answers that. */
  async function askToSave(commit: () => Promise<never>): Promise<{ user: UserEvent; view: RenderResult }> {
    const user = userEvent.setup()
    const view = open()
    await user.type(await subject(), 'Gate report')
    await preview(user)
    vi.mocked(api.generateDocument).mockImplementationOnce(commit)
    await user.click(await screen.findByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(api.generateDocument).toHaveBeenCalledTimes(2))
    jobs.polled = true
    return { user, view }
  }

  const lost = (): Promise<never> => Promise.reject(new TypeError('Failed to fetch'))
  const unanswered = (): Promise<never> => new Promise(() => {})
  const warning = (): HTMLElement | null => screen.queryByText(en.application.draft.maybeSaved)

  /** Opens the form again, as a new load of the app. */
  async function comeBack(view: RenderResult): Promise<RenderResult> {
    view.unmount()
    jobs.polled = true
    const next = open()
    await answered()
    return next
  }

  it.each([
    ['the answer is lost', lost],
    ['the server fails', () => Promise.reject(new ApiError(502, 'BAD_GATEWAY', 'Bad gateway'))],
  ])('says the form may be saved when %s, then and on the next visit', async (_case, answer) => {
    jobs.polled = false
    const { view } = await askToSave(answer)

    await waitFor(() => expect(screen.getAllByText(en.application.draft.maybeSaved).length).toBeGreaterThan(0))
    expect(screen.queryByText(en.errors.network)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Save/ })).toBeEnabled()

    await comeBack(view)
    expect(await subject()).toHaveValue('Gate report')
    expect(warning()).toBeVisible()
  })

  it('warns after a refresh before the answer to Save', async () => {
    jobs.polled = false
    const { view } = await askToSave(unanswered)

    await comeBack(view)

    expect(await subject()).toHaveValue('Gate report')
    expect(warning()).toBeVisible()
  })

  it('warns on leaving and returning before the answer, and still asks the job afterwards', async () => {
    jobs.polled = false
    let accept = (): void => {}
    await askToSave(() => new Promise<never>((resolve) => {
      accept = () => resolve({ job_id: 'job-2' } as never)
    }))

    act(() => void router.go!('/services'))
    act(() => void router.go!('/services/demo'))
    await answeredWith('Gate report')
    expect(warning()).toBeVisible()

    await act(async () => accept())
    server.set('job-2', 'done')
    act(() => void router.go!('/services'))
    act(() => void router.go!('/services/demo'))
    await waitFor(async () => expect(await answered()).toHaveValue(''))
  })

  it('leaves an ordinary draft when the server refuses the Save', async () => {
    jobs.polled = false
    let refuse = (): void => {}
    const { view } = await askToSave(() => new Promise<never>((_resolve, reject) => {
      refuse = () => reject(new ApiError(422, 'VALIDATION', 'Refused by the server'))
    }))
    expect(stored(), 'while it is asked').toContain('__sent')

    await act(async () => refuse())

    expect(screen.getAllByText('Refused by the server').length).toBeGreaterThan(0)
    expect(stored()).not.toContain('__sent')
    await comeBack(view)
    expect(screen.getByText('Draft restored')).toBeVisible()
    expect(warning()).not.toBeInTheDocument()
  })

  it('marks no draft for a preview, only for a Save', async () => {
    const user = userEvent.setup()
    open()
    await user.type(await subject(), 'Gate report')
    await pastAutosave()
    vi.mocked(api.generateDocument).mockImplementationOnce(lost)
    const submit = screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!
    jobs.polled = false
    await user.click(submit)
    await waitFor(() => expect(screen.getAllByText(en.errors.network).length).toBeGreaterThan(0))
    expect(stored()).not.toContain('__sent')

    await preview(user)
    expect(stored()).not.toContain('__sent')
    vi.mocked(api.generateDocument).mockImplementationOnce(unanswered)
    await user.click(await screen.findByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(stored()).toContain('__sent'))
  })

  it('keeps the warning through typing, another preview and the next visits', async () => {
    jobs.polled = false
    const { user, view } = await askToSave(lost)
    await user.click(screen.getByRole('button', { name: 'Fields' }))
    expect(screen.getAllByText(en.application.draft.maybeSaved), 'said once').toHaveLength(1)
    await user.type(await subject(), '!')
    await pastAutosave()
    jobs.polled = false
    jobs.clear()
    await user.click(screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!)
    await waitFor(() => expect(jobs.has('job-2')).toBe(true))
    finishJob('job-2', { status: 'done' })
    await user.click(screen.getByRole('button', { name: 'Fields' }))
    expect(warning(), 'this visit').toBeInTheDocument()

    const next = await comeBack(view)
    expect(await subject()).toHaveValue('Gate report!')
    expect(warning(), 'the next').toBeVisible()
    await user.type(await subject(), '?')
    await pastAutosave()
    await comeBack(next)
    expect(warning(), 'and the one after').toBeVisible()
  })

  it('keeps the warning when text is typed after a job that could not be asked', async () => {
    await saveAndLeave()
    server.set('job-2', new ApiError(404, 'JOB_NOT_FOUND', 'gone'))
    const user = userEvent.setup()
    const view = open()
    await user.type(await answeredWith('Gate report'), '!')
    await pastAutosave()

    await comeBack(view)

    expect(await subject()).toHaveValue('Gate report!')
    expect(warning()).toBeVisible()
  }, 15_000)

  it('drops the warning once the form is filed', async () => {
    jobs.polled = false
    const { user, view } = await askToSave(lost)
    const next = await comeBack(view)
    expect(warning()).toBeVisible()

    jobs.polled = false
    jobs.clear()
    vi.mocked(api.generateDocument).mockResolvedValueOnce({ job_id: 'job-3' } as never)
    vi.mocked(api.generateDocument).mockResolvedValueOnce({ job_id: 'job-4' } as never)
    await user.click(screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!)
    await waitFor(() => expect(jobs.has('job-3')).toBe(true))
    finishJob('job-3', { status: 'done' })
    await user.click(await screen.findByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(jobs.has('job-4')).toBe(true))
    finishJob('job-4', { status: 'done' })

    expect(stored()).toBeNull()
    expect(warning()).not.toBeInTheDocument()
    server.set('job-4', 'done')
    jobs.polled = true
    next.unmount()
    open()
    expect(await answered()).toHaveValue('')
    expect(warning()).not.toBeInTheDocument()
  })

  it('drops the warning with a discarded draft', async () => {
    jobs.polled = false
    const { user, view } = await askToSave(lost)
    const next = await comeBack(view)
    expect(warning()).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Discard draft' }))
    await user.type(await subject(), 'Fresh')
    await pastAutosave()
    await comeBack(next)

    expect(await subject()).toHaveValue('Fresh')
    expect(screen.getByText('Draft restored')).toBeVisible()
    expect(warning()).not.toBeInTheDocument()
  })

  it('lets the mark end with its draft', async () => {
    await saveAndLeave()
    expect(stored() ?? '', 'the mark').toContain('job-2')
    const later = Date.now() + 24 * 60 * 60 * 1000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later)

    open()

    expect(await subject()).toHaveValue('')
    expect(api.getJob).not.toHaveBeenCalled()
    expect(stored()).toBeNull()
    clock.mockRestore()
  })

  const forEmployees = (): void => {
    vi.mocked(api.listTemplates).mockResolvedValue({
      items: [{ id: 'Demo', name_en: 'Demo form', name_ar: 'نموذج', category: 'personnel', notifies_employee: false }],
    } as never)
  }

  it.each(['done', 'failed'] as const)('asks before a certificate from Intake meets a held draft whose job is %s', async (status) => {
    forEmployees()
    vi.mocked(api.getTemplateFields).mockResolvedValue({
      meta: {},
      needs_manager: false,
      needs_submitter: false,
      fields: [{ id: 'subject', type: 'text' }],
      attachment_slots: [{ key: 'medical_certificate', label_en: 'Certificate', label_ar: 'شهادة', required: false }],
    } as never)
    await saveAndLeave('/services/demo?employee_id=G1')
    server.set('job-2', status)

    const view = open('/services')
    act(() => {
      void router.go!('/services/demo?employee_id=G2', {
        state: { injectedAttachment: { slotKey: 'medical_certificate', staged: { token: 'scan-1', filename: 'c.pdf', size: 9 } } },
      })
    })
    expect(await answered()).toHaveValue('')
    view.unmount()

    // A filed draft makes way for the certificate; an unfiled one is not replaced.
    expect(JSON.parse(stored() ?? '{}')).toMatchObject(status === 'done'
      ? { __employeeId: 'G2', __attachments: { slots: { medical_certificate: { token: 'scan-1' } } } }
      : { __employeeId: 'G1', subject: 'Gate report' })
  })

  it('makes only the form that holds the draft wait for the job', async () => {
    forEmployees()
    await saveAndLeave('/services/demo?employee_id=G1')

    const other = open('/services/demo?employee_id=G2')
    expect(await subject()).toHaveValue('')
    expect(api.getJob).not.toHaveBeenCalled()
    other.unmount()

    open('/services/demo?employee_id=G1')
    await waitFor(() => expect(api.getJob).toHaveBeenCalledWith('job-2'))
    server.set('job-2', 'failed')
    await answeredWith('Gate report')
  })
})
