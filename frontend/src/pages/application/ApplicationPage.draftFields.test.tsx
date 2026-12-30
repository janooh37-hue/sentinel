/** Unfinished forms with the real field controls and the real draft storage. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, type RenderResult } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type Location, type NavigateFunction } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ApiModule from '@/lib/api'
import { api, ApiError, type JobStatusResponse, type SessionUser } from '@/lib/api'
import { AuthContext, type AuthContextValue } from '@/lib/authContext'
import type * as AuthModule from '@/lib/authContext'
import { adoptDraftOwner, draftKeyFor, endDraftSession, saveDraft } from '@/lib/formDrafts'
import { serviceHref } from '@/lib/quickActions'
import en from '@/locales/en.json'
import { ApplicationPage } from './ApplicationPage'

const SAVED_SIG = 'data:image/png;base64,SAVED'
// Valid base64: saving to the profile reads it back.
const DRAWN_SIG = 'data:image/png;base64,RFJBV04='
const OFFICER = vi.hoisted(() => ({ id: 7, role: 'operator', scoped_role: null, employee_id: 'G7' }))

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listTemplates: vi.fn(),
      getSettings: async () => ({ sms_autosend_enabled: false }),
      getTemplateFields: vi.fn(),
      getFormPapers: async () => ({ protect_only: false, forms: {} }),
      generateDocument: vi.fn(),
      createWordBook: vi.fn(),
      getBook: vi.fn(),
      getBookVersionFields: vi.fn(),
      getEmployeeSignature: vi.fn(),
      uploadSignature: vi.fn(),
      lookupEmployees: async () => ({ items: [{ id: 'G1', name_en: 'Person one' }, { id: 'G2', name_en: 'Person two' }], total: 2 }),
      getEmployeeLookup: vi.fn(),
      listSubmitters: vi.fn(),
      listManagers: async () => [{ id: 5, name_en: 'Chosen Manager', name_ar: null, title: null, active: true }],
      listBookClassifications: async () => ({ items: [] }),
      listWordTemplates: vi.fn(),
      getWordTemplateTable: async () => ({ has_table: true, columns: ['Item'] }),
    },
  }
})
vi.mock('@/lib/authContext', async (original) => ({
  ...(await original<typeof AuthModule>()),
  useAuth: () => ({ status: 'authed', user: OFFICER }),
}))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ isLoading: false, has: () => true }) }))
vi.mock('@/components/application/AttachmentsBlock', () => ({ AttachmentsBlock: () => null }))
vi.mock('@/components/application/WordTemplateManager', () => ({ WordTemplateManager: () => null }))
vi.mock('@/components/signature/SignatureDrawPanel', () => ({
  SignatureDrawPanel: ({ onUse }: { onUse: (dataUrl: string, save: boolean) => void }) => (
    <>
      <button type="button" onClick={() => onUse('data:image/png;base64,RFJBV04=', false)}>Use drawn signature</button>
      <button type="button" onClick={() => onUse('data:image/png;base64,RFJBV04=', true)}>Save drawn signature to profile</button>
    </>
  ),
}))
vi.mock('@/components/extraction/ExtractionDropzone', () => ({
  ExtractionDropzone: ({ onExtracted }: { onExtracted: (result: unknown) => void }) => (
    <button type="button" onClick={() => onExtracted({})}>Scan paper</button>
  ),
}))
vi.mock('@/components/extraction/ExtractionReviewPanel', () => ({
  ExtractionReviewPanel: ({ onAccept }: { onAccept: (values: Record<string, string>) => void }) => (
    <button type="button" onClick={() => onAccept({ iban: 'AE070331234567890123456' })}>Accept scan</button>
  ),
}))
vi.mock('./EmployeeHeader', () => ({
  EmployeeHeader: ({ selectedId, onSelect }: { selectedId: string | null; onSelect?: (id: string | null) => void }) =>
    selectedId ? (
      <>
        {['G1', 'G2'].map((id) => <button key={id} type="button" onClick={() => onSelect?.(id)}>{`Change to ${id}`}</button>)}
        <button type="button" onClick={() => onSelect?.(null)}>Clear employee</button>
      </>
    ) : (
      <>
        <button type="button" onClick={() => onSelect?.('G1')}>Pick employee</button>
        <button type="button" onClick={() => onSelect?.('G2')}>Pick G2</button>
      </>
    ),
}))
// The real editor is an iframe: what is typed there never reaches the form's events.
const editor = vi.hoisted((): { type: (html: string) => void } => ({ type: () => {} }))
vi.mock('@/components/ui/rich-editor', async () => {
  const { useController } = await import('react-hook-form')
  return {
    RichEditor: ({ name }: { name: string }) => {
      const { field } = useController({ name })
      Object.assign(editor, { type: field.onChange })
      return <div data-testid="rich-editor" />
    },
  }
})
const jobs = vi.hoisted(() => new Map<string, (job: JobStatusResponse) => void>())
vi.mock('./JobStatus', () => ({
  JobStatus: ({ jobId, onDone }: { jobId: string; onDone: (job: JobStatusResponse) => void }) => {
    jobs.set(jobId, onDone)
    return null
  },
}))
vi.mock('@/lib/useKeyboardShortcuts', () => ({ useShortcutAction: vi.fn() }))
vi.mock('@/hooks/useEmailBasket', () => ({ useEmailBasket: () => ({ baskets: [] }) }))

const LEAVE = 'Leave Application Form'
const SALARY = 'Salary Transfer Request'
const MATERIAL = 'Material Request Form'
const BOOK = 'General Book'
const RESIGNATION = 'Resignation Letter'
const RELEASE = 'Passport Release List'
const field = (id: string, type: string, options?: string[]) => ({ id, type, options, label_en: id, label_ar: id, required: false })
const FIELDS: Record<string, ReturnType<typeof field>[]> = {
  [LEAVE]: [
    field('start_date', 'date'),
    field('end_date', 'date'),
    field('total_days', 'text'),
    field('hand_sign_employee', 'hand_sign_checkbox'),
    field('employee_sig_path', 'signature'),
  ],
  [SALARY]: [field('iban', 'text')],
  [MATERIAL]: [field('items', 'items_table')],
  [BOOK]: [field('subject', 'text'), field('body', 'arabic_rich_full')],
  [RESIGNATION]: [field('reason', 'arabic_rich')],
  [RELEASE]: [field('items', 'employees_table'), field('interviewer_id', 'interviewer_picker'), field('note', 'arabic_rich')],
}

const newClient = (): QueryClient => new QueryClient({ defaultOptions: { queries: { retry: false } } })

/** Lets a test follow a link the page itself does not hold. */
const router = {} as { go: NavigateFunction; at: Location }
function Navigator(): null {
  Object.assign(router, { go: useNavigate(), at: useLocation() })
  return null
}

function open(template: string, search = '', client = newClient(), state?: object): RenderResult {
  return render(
    <AuthContext.Provider value={{ user: OFFICER as SessionUser } as AuthContextValue}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[{ pathname: serviceHref(template), search, state }]}>
          <Navigator />
          <Routes>
            <Route path="/services/:slug?" element={<ApplicationPage />} />
            <Route path="/books/:id/word" element={<div>Word session</div>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AuthContext.Provider>,
  )
}

const draft = (template: string): Record<string, unknown> => JSON.parse(window.localStorage.getItem(draftKeyFor(template)) ?? '{}')
const pastAutosave = (): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, 500)))
const embed = (): Promise<HTMLElement> => screen.findByRole('checkbox', { name: en.empSig.embed })
const textbox = (name: string): Promise<HTMLElement> => screen.findByRole('textbox', { name: new RegExp(`^${name}`) })
const templatePicker = (): HTMLElement => screen.getByRole('combobox', { name: en.books.word.templatePicker })
const people = (): unknown[] => (draft(RELEASE).items as { employee_id: string }[] | undefined)?.map((row) => row.employee_id) ?? []

/** A server answer the test releases when it chooses to. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function addPerson(user: ReturnType<typeof userEvent.setup>, id: string): Promise<void> {
  await user.click(await screen.findByRole('combobox', { name: /employee/i }))
  await user.click(await screen.findByRole('option', { name: new RegExp(id) }))
}

const finishJob = (id: string, status: 'done' | 'failed'): void => {
  act(() => jobs.get(id)?.({ job_id: id, status, documents: [{ role: 'primary' }] } as JobStatusResponse))
}

const previewButton = (): HTMLElement =>
  screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!

async function save(user: ReturnType<typeof userEvent.setup>, status: 'done' | 'failed'): Promise<void> {
  await user.click(previewButton())
  await waitFor(() => expect(jobs.has('job-1')).toBe(true))
  finishJob('job-1', 'done')
  await user.click(await screen.findByRole('button', { name: /^Save/ }))
  await waitFor(() => expect(jobs.has('job-2')).toBe(true))
  finishJob('job-2', status)
}

beforeEach(() => {
  window.localStorage.clear()
  jobs.clear()
  adoptDraftOwner(OFFICER.id)
  vi.mocked(api.listTemplates).mockResolvedValue({
    items: Object.keys(FIELDS).map((id) => ({
      id, name_en: id, name_ar: id, notifies_employee: false,
      category: id === LEAVE || id === SALARY || id === RESIGNATION ? 'personnel' : 'admin',
    })),
  } as never)
  vi.mocked(api.getTemplateFields).mockImplementation(async (id) => ({
    meta: {}, needs_manager: false, needs_submitter: false, attachment_slots: [], fields: FIELDS[id],
  }) as never)
  let job = 0
  vi.mocked(api.generateDocument).mockImplementation(async () => ({ job_id: `job-${++job}` }))
  vi.mocked(api.createWordBook).mockResolvedValue({ book_id: 99 } as never)
  vi.mocked(api.listWordTemplates).mockResolvedValue([{ name: 'Tools.docx', kind: 'custom' }] as never)
  vi.mocked(api.getEmployeeSignature).mockResolvedValue({ dataUrl: SAVED_SIG, updatedAt: null })
  vi.mocked(api.uploadSignature).mockResolvedValue(undefined as never)
  vi.mocked(api.getEmployeeLookup).mockImplementation(async (id) => ({ id, name_en: id }) as never)
  vi.mocked(api.listSubmitters).mockResolvedValue([])
})

afterEach(() => {
  endDraftSession()
  vi.clearAllMocks()
})

describe('ApplicationPage drafts with the real fields', () => {
  it('keeps the stored draft until something is changed for another employee', async () => {
    saveDraft(LEAVE, { total_days: '3', __employeeId: 'G1' })
    const user = userEvent.setup()
    open(LEAVE, '?employee_id=G2')
    // The signature tick and the start date are filled in by the form itself.
    await waitFor(async () => expect(await embed()).toBeChecked())
    await user.click(screen.getByRole('button', { name: en.empSig.replace }))
    await pastAutosave()
    expect(draft(LEAVE).__employeeId, 'draft after only opening the form').toBe('G1')

    await user.type(await textbox('total_days'), '5')
    await pastAutosave()

    expect(draft(LEAVE)).toMatchObject({ __employeeId: 'G2', total_days: '5' })
  })

  it.each(['done', 'failed'] as const)('keeps the stored draft when an untouched form for another employee has a %s save', async (status) => {
    saveDraft(LEAVE, { total_days: '3', __employeeId: 'G1' })
    const user = userEvent.setup()
    open(LEAVE, '?employee_id=G2')
    await embed()

    await save(user, status)

    expect(draft(LEAVE).__employeeId, `draft after a ${status} save`).toBe('G1')
  })

  it('saves a first employee pick and removes it once that form is filed', async () => {
    const user = userEvent.setup()
    open(LEAVE)
    await user.click(await screen.findByRole('button', { name: 'Pick employee' }))
    await pastAutosave()
    expect(draft(LEAVE).__employeeId).toBe('G1')
    await embed()

    await save(user, 'done')

    expect(window.localStorage.getItem(draftKeyFor(LEAVE)), 'filed form').toBeNull()
  })

  it('saves what is typed in the rich editor', async () => {
    open(RESIGNATION)
    await screen.findByTestId('rich-editor')

    act(() => { editor.type('<p>Family reasons</p>') })
    await pastAutosave()

    expect(draft(RESIGNATION).reason).toBe('<p>Family reasons</p>')
  })

  it('saves a quantity the field writes with setValue', async () => {
    const user = userEvent.setup()
    open(MATERIAL, '?paper=en')
    await user.click(await screen.findByRole('button', { name: /add row/i }))
    await pastAutosave()
    window.localStorage.removeItem(draftKeyFor(MATERIAL))

    await user.type(screen.getByRole('textbox', { name: /qty/i }), '4')
    await pastAutosave()

    expect(draft(MATERIAL).items).toEqual([expect.objectContaining({ qty: '4' })])
  })

  it('saves values accepted from a scan', async () => {
    const user = userEvent.setup()
    open(SALARY, '?employee_id=G1')
    await user.click(await screen.findByRole('button', { name: 'Scan paper' }))

    await user.click(screen.getByRole('button', { name: 'Accept scan' }))
    await pastAutosave()

    expect(draft(SALARY).iban).toBe('AE070331234567890123456')
  })

  it.each(['first loaded', 'already cached'])('keeps the signature left switched off, signature %s', async (answer) => {
    const user = userEvent.setup()
    const client = newClient()
    const first = open(LEAVE, '?employee_id=G1', client)
    await waitFor(async () => expect(await embed()).toBeChecked())
    await user.click(await embed())
    first.unmount()

    open(LEAVE, '?employee_id=G1', answer === 'already cached' ? client : newClient())

    expect(await embed(), 'restored embed choice').not.toBeChecked()
    await pastAutosave()
    expect(draft(LEAVE).hand_sign_employee).toBe(false)
  })

  it('keeps a drawn signature', async () => {
    const user = userEvent.setup()
    const first = open(LEAVE, '?employee_id=G1')
    await user.click(await screen.findByRole('button', { name: en.empSig.replace }))
    await user.click(screen.getByRole('button', { name: 'Use drawn signature' }))
    first.unmount()

    open(LEAVE, '?employee_id=G1')

    await embed()
    expect(screen.getByRole('img', { name: en.empSig.title })).toHaveAttribute('src', DRAWN_SIG)
    expect(draft(LEAVE).employee_sig_path).toBe(DRAWN_SIG)
  })

  it('ticks a saved signature on a restored draft that never chose', async () => {
    saveDraft(LEAVE, { total_days: '3', __employeeId: 'G1' })
    const client = newClient()
    client.setQueryData(['employee-signature', 'G1'], { dataUrl: SAVED_SIG, updatedAt: null })

    open(LEAVE, '?employee_id=G1', client)

    await waitFor(async () => expect(await embed()).toBeChecked())
  })

  it('brings back the chosen Word template and its typed rows', async () => {
    const user = userEvent.setup()
    const first = open(BOOK)
    await screen.findByRole('option', { name: 'Tools' })
    await user.selectOptions(screen.getByRole('combobox', { name: en.books.word.templatePicker }), 'Tools.docx')
    await pastAutosave()
    expect(draft(BOOK).__template, 'choosing a template alone is saved').toBe('Tools.docx')
    await user.click(await screen.findByRole('button', { name: /add row/i }))
    await user.type(screen.getByRole('table').querySelector('input')!, 'Radio')
    await user.type(await textbox('subject'), 'Tools letter')
    first.unmount()
    saveDraft(BOOK, { ...draft(BOOK), __classification: '1/2' })

    open(BOOK)

    await waitFor(() => expect(screen.getByRole('combobox', { name: en.books.word.templatePicker })).toHaveValue('Tools.docx'))
    expect((await screen.findByRole('table')).querySelector('input')).toHaveValue('Radio')
    await user.click(screen.getByRole('button', { name: en.application.startWord }))
    await waitFor(() => expect(api.createWordBook).toHaveBeenCalled())
    expect(vi.mocked(api.createWordBook).mock.calls[0]![0]).toMatchObject({
      template_name: 'Tools.docx',
      table_rows: [{ c0: 'Radio' }],
    })
  })

  it('starts a General Book in Word only once its signing manager is chosen', async () => {
    vi.mocked(api.getTemplateFields).mockResolvedValue({
      meta: {}, needs_manager: true, needs_submitter: false, attachment_slots: [],
      fields: [...FIELDS[BOOK]!, { ...field('manager_id', 'manager_picker'), required: true }],
    } as never)
    saveDraft(BOOK, { subject: 'Letter', __classification: '1/2' })
    const user = userEvent.setup()
    open(BOOK)
    await waitFor(async () => expect(await textbox('subject')).toHaveValue('Letter'))
    const start = screen.getByRole('button', { name: en.application.startWord })
    await user.click(start)
    expect(await screen.findAllByText(en.books.word.managerRequired)).not.toHaveLength(0)
    expect(api.createWordBook).not.toHaveBeenCalled()

    await user.click(screen.getByRole('combobox', { name: /manager_id/ }))
    await user.click(await screen.findByRole('option', { name: 'Chosen Manager' }))
    await user.click(start)
    await waitFor(() => expect(api.createWordBook).toHaveBeenCalled())
    expect(vi.mocked(api.createWordBook).mock.calls[0]![0]).toMatchObject({ manager_id: 5 })
  })

  it.each([
    ['still signs', 5, 5],
    ['no longer signs', 4, null],
  ])('revises for the record\u2019s manager only while they sign: %s', async (_, stored, sent) => {
    vi.mocked(api.getTemplateFields).mockResolvedValue({
      meta: {}, needs_manager: true, needs_submitter: false, attachment_slots: [],
      fields: [...FIELDS[SALARY]!, field('manager_id', 'manager_picker')],
    } as never)
    vi.mocked(api.getBook).mockResolvedValue({ id: 12, versions: [{ id: 1 }], approval_state: 'none' } as never)
    vi.mocked(api.getBookVersionFields).mockResolvedValue({ fields: { iban: 'FILED' }, employees: [], manager_id: stored })
    const user = userEvent.setup()
    open(SALARY, '?employee_id=G1&revise=12')
    await waitFor(async () => expect(await textbox('iban')).toHaveValue('FILED'))
    if (sent === null) await screen.findByText(en.application.signerDropped)
    else await screen.findByDisplayValue('Chosen Manager')

    await user.click(previewButton())

    // Null, not left out: the server would keep the record's own manager.
    await waitFor(() => expect(vi.mocked(api.generateDocument).mock.calls.at(-1)![0]).toHaveProperty('manager_id', sent))
  })

  it('does not submit on another template when the chosen one is gone', async () => {
    saveDraft(BOOK, { subject: 'Old letter', table_rows: [{ c0: 'Radio' }], __template: 'Gone.docx', __classification: '1/2' })
    const user = userEvent.setup()
    open(BOOK)
    expect(await screen.findByRole('alert')).toHaveTextContent(en.books.word.templateUnavailable)
    const picker = screen.getByRole('combobox', { name: en.books.word.templatePicker })
    expect(picker).toHaveValue('Gone.docx')

    await user.click(screen.getByRole('button', { name: en.application.startWord }))
    await pastAutosave()

    expect(api.createWordBook, 'submit with a missing template').not.toHaveBeenCalled()
    await user.selectOptions(picker, 'Tools.docx')
    expect((await screen.findByRole('table')).querySelector('input')).toHaveValue('Radio')
  })

  it('saves a person the server resolves after the click that added them', async () => {
    const submitters = deferred<never[]>()
    vi.mocked(api.listSubmitters).mockReturnValue(submitters.promise)
    const lookup = deferred<never>()
    vi.mocked(api.getEmployeeLookup).mockReturnValue(lookup.promise)
    const user = userEvent.setup()
    const first = open(RELEASE)
    await user.click(await screen.findByText('interviewer_id'))
    // The interviewer field fills itself in once its list arrives.
    await act(async () => submitters.resolve([{ id: 3, name: 'Me', employee_id: 'G7' }] as never))
    await pastAutosave()
    expect(window.localStorage.getItem(draftKeyFor(RELEASE)), 'draft after a tap and a late default').toBeNull()

    await addPerson(user, 'G1')
    await pastAutosave()
    await act(async () => lookup.resolve({ id: 'G1', name_en: 'Person one' } as never))
    await pastAutosave()
    expect(people(), 'people stored after the lookup').toEqual(['G1'])
    first.unmount()

    open(RELEASE)
    expect(await screen.findByRole('button', { name: /G1$/ }), 'restored row').toBeVisible()
  })

  it('saves a person added by a click that comes with no pointer or key event', async () => {
    // How some assistive tools activate a control.
    open(RELEASE)
    fireEvent.click(await screen.findByRole('combobox', { name: /employee/i }))
    fireEvent.click(await screen.findByRole('option', { name: /G1/ }))
    await screen.findByRole('button', { name: /G1$/ })
    await pastAutosave()

    expect(people()).toEqual(['G1'])
  })

  it('saves a signature drawn to the profile once the upload returns, not the late tick before it', async () => {
    saveDraft(LEAVE, { total_days: '3', __employeeId: 'G1' })
    const signature = deferred<{ dataUrl: string; updatedAt: null }>()
    vi.mocked(api.getEmployeeSignature).mockReturnValueOnce(signature.promise)
    const upload = deferred<never>()
    vi.mocked(api.uploadSignature).mockReturnValue(upload.promise)
    const user = userEvent.setup()
    open(LEAVE, '?employee_id=G2')
    await user.click(await screen.findByText('total_days'))
    await act(async () => signature.resolve({ dataUrl: SAVED_SIG, updatedAt: null }))
    await waitFor(async () => expect(await embed()).toBeChecked())
    await pastAutosave()
    expect(draft(LEAVE).__employeeId, 'draft after a tap and the late signature tick').toBe('G1')

    await user.click(screen.getByRole('button', { name: en.empSig.replace }))
    await user.click(screen.getByRole('button', { name: 'Save drawn signature to profile' }))
    await waitFor(() => expect(api.uploadSignature).toHaveBeenCalled())
    await pastAutosave()
    await act(async () => upload.resolve(undefined as never))
    await pastAutosave()

    expect(draft(LEAVE)).toMatchObject({ __employeeId: 'G2', employee_sig_path: DRAWN_SIG })
  })

  it('keeps another employee\u2019s draft when the editor only reports that it is still empty', async () => {
    saveDraft(RESIGNATION, { reason: '<p>G1 reason</p>', __employeeId: 'G1' })
    const user = userEvent.setup()
    open(RESIGNATION, '?employee_id=G2')
    await screen.findByTestId('rich-editor')
    await user.click(screen.getByTestId('rich-editor'))

    // What the phone toolbar toggle does before it rebuilds the editor.
    act(() => { editor.type('') })
    await pastAutosave()

    expect(draft(RESIGNATION).__employeeId).toBe('G1')
  })

  it('writes a restored draft back when a control corrects it by itself', async () => {
    saveDraft(RELEASE, { items: [], interviewer_id: '99' })
    vi.mocked(api.listSubmitters).mockResolvedValue([{ id: 3, name: 'Me', employee_id: 'G5' }] as never)
    open(RELEASE)

    // Submitter 99 has been deleted: the field drops it with no action from anyone.
    await waitFor(() => expect(draft(RELEASE).interviewer_id).toBe(''))
  })

  it('saves the first change after filing, and nothing of the filed form before it', async () => {
    const user = userEvent.setup()
    open(RELEASE)
    await addPerson(user, 'G1')
    await screen.findByRole('button', { name: /G1$/ })
    act(() => { editor.type('<p>For renewal</p>') })
    await pastAutosave()
    expect(people()).toEqual(['G1'])
    await save(user, 'done')

    await user.click(screen.getByRole('button', { name: en.application.tabs.fields }))
    await screen.findByRole('button', { name: /G1$/ })
    // What the phone toolbar toggle does: the editor reports the filed text again.
    act(() => { editor.type('<p>For renewal</p>') })
    await pastAutosave()
    expect(window.localStorage.getItem(draftKeyFor(RELEASE)), 'the filed form').toBeNull()

    await addPerson(user, 'G2')
    await screen.findByRole('button', { name: /G2$/ })
    await pastAutosave()
    expect(people(), 'the reopened form').toEqual(['G1', 'G2'])
  })

  it.each(['cannot be read', 'is still loading'])('names the chosen template and will not submit while the list %s', async (state) => {
    saveDraft(BOOK, { subject: 'Old letter', __template: 'Tools.docx', __classification: '1/2' })
    vi.mocked(api.listWordTemplates).mockImplementation(async () => {
      if (state === 'cannot be read') throw new ApiError(403, 'FORBIDDEN', 'no')
      return new Promise<never>(() => {})
    })
    const user = userEvent.setup()
    open(BOOK)
    await screen.findByText('Draft restored')
    await pastAutosave()
    expect(templatePicker(), 'the shown choice').toHaveValue('Tools.docx')

    await user.click(screen.getByRole('button', { name: en.application.startWord }))
    await pastAutosave()

    expect(api.createWordBook, 'submit on a template nobody can see').not.toHaveBeenCalled()
    const message = state === 'cannot be read' ? en.common.loadError : en.common.loading
    expect(screen.getAllByText(message, { exact: false }).length).toBeGreaterThan(0)
    // Choosing again is the way out while the list is away.
    await user.selectOptions(templatePicker(), '')
    await user.click(screen.getByRole('button', { name: en.application.startWord }))
    await waitFor(() => expect(api.createWordBook).toHaveBeenCalled())
    expect(vi.mocked(api.createWordBook).mock.calls[0]![0].template_name).toBeUndefined()
  })

  it.each(['fails', 'is still running'])('will not send a restored template on an earlier list while its refresh %s', async (refresh) => {
    saveDraft(BOOK, { subject: 'Old letter', __template: 'Tools.docx', __classification: '1/2' })
    // Loaded a moment ago and, by the app's own rule, too fresh to ask again.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
    client.setQueryData(['word-templates'], [{ name: 'Tools.docx', kind: 'custom' }], { updatedAt: Date.now() - 1_000 })
    vi.mocked(api.listWordTemplates).mockImplementation(async () => {
      if (refresh === 'fails') throw new ApiError(500, 'SERVER_ERROR', 'no')
      return new Promise<never>(() => {})
    })
    const user = userEvent.setup()
    open(BOOK, '', client)
    await screen.findByText('Draft restored')

    await user.click(screen.getByRole('button', { name: en.application.startWord }))
    await pastAutosave()
    expect(api.createWordBook, 'submit on a list not checked in this visit').not.toHaveBeenCalled()

    if (refresh === 'fails') {
      vi.mocked(api.listWordTemplates).mockResolvedValue([{ name: 'Tools.docx', kind: 'custom' }] as never)
      await user.click(screen.getByRole('button', { name: en.common.retry }))
      await waitFor(() => expect(screen.queryByRole('button', { name: en.common.retry })).not.toBeInTheDocument())
    } else {
      // Picked by hand from the list on screen, it needs no new check.
      await user.selectOptions(templatePicker(), '')
      await user.selectOptions(templatePicker(), 'Tools.docx')
    }
    await user.click(screen.getByRole('button', { name: en.application.startWord }))

    await waitFor(() => expect(api.createWordBook).toHaveBeenCalled())
    expect(vi.mocked(api.createWordBook).mock.calls[0]![0].template_name).toBe('Tools.docx')
  })

  it('does not offer to file a preview the rich editor has moved past', async () => {
    const post = deferred<{ job_id: string }>()
    vi.mocked(api.generateDocument).mockReturnValueOnce(post.promise)
    const user = userEvent.setup()
    open(RESIGNATION, '?employee_id=G1')
    await screen.findByTestId('rich-editor')
    act(() => { editor.type('<p>First</p>') })
    await user.click(previewButton())
    await waitFor(() => expect(api.generateDocument).toHaveBeenCalled())

    // The editor's frame stays open while the request waits.
    act(() => { editor.type('<p>First, last words</p>') })
    await act(async () => post.resolve({ job_id: 'job-0' }))
    await waitFor(() => expect(jobs.has('job-0')).toBe(true))
    finishJob('job-0', 'done')

    expect(screen.queryByRole('button', { name: /^Save/ }), 'Save on an outdated preview').not.toBeInTheDocument()
    expect(screen.getByText(en.application.previewChanged)).toBeVisible()
    await pastAutosave()
    expect(draft(RESIGNATION).reason).toBe('<p>First, last words</p>')

    await save(user, 'done')
    expect(vi.mocked(api.generateDocument).mock.calls.at(-1)![0].fields.reason).toBe('<p>First, last words</p>')
    expect(window.localStorage.getItem(draftKeyFor(RESIGNATION)), 'filed form').toBeNull()
  })

  it('does not bring a filed form back over a value typed and cleared during its preview', async () => {
    const post = deferred<{ job_id: string }>()
    vi.mocked(api.generateDocument).mockReturnValueOnce(post.promise)
    const user = userEvent.setup()
    open(RESIGNATION, '?employee_id=G1')
    await screen.findByTestId('rich-editor')
    await user.click(previewButton())
    await waitFor(() => expect(api.generateDocument).toHaveBeenCalled())
    act(() => { editor.type('<p>x</p>') })
    act(() => { editor.type('') })
    await act(async () => post.resolve({ job_id: 'job-0' }))
    await waitFor(() => expect(jobs.has('job-0')).toBe(true))
    finishJob('job-0', 'done')
    await pastAutosave()

    await user.click(await screen.findByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(jobs.has('job-1')).toBe(true))
    finishJob('job-1', 'done')
    await pastAutosave()

    expect(window.localStorage.getItem(draftKeyFor(RESIGNATION)), 'filed form').toBeNull()
  })

  it('holds Preview while a person is still loading', async () => {
    const lookup = deferred<never>()
    vi.mocked(api.getEmployeeLookup).mockImplementation(async (id) => (
      id === 'G2' ? lookup.promise : ({ id, name_en: id } as never)
    ))
    const user = userEvent.setup()
    open(RELEASE)
    await addPerson(user, 'G1')
    await screen.findByRole('button', { name: /G1$/ })
    await addPerson(user, 'G2')

    expect(previewButton(), 'Preview without the late person').toBeDisabled()
    expect(screen.getByText(en.common.loading)).toBeVisible()

    await act(async () => lookup.resolve({ id: 'G2', name_en: 'G2' } as never))
    expect(previewButton()).toBeEnabled()
    await pastAutosave()
    expect(people()).toEqual(['G1', 'G2'])
    await save(user, 'done')
    expect(vi.mocked(api.generateDocument).mock.calls.at(-1)![0].fields.items).toMatchObject([
      { employee_id: 'G1' }, { employee_id: 'G2' },
    ])
  })

  const pick = async (user: UserEvent, name: string): Promise<void> => {
    await user.click(await screen.findByRole('button', { name }))
  }

  it('keeps the unfinished form while the picker moves to another employee and back', async () => {
    const user = userEvent.setup()
    open(LEAVE, '?employee_id=G1')
    await user.type(await textbox('total_days'), '3')
    await pastAutosave()

    await pick(user, 'Change to G2')
    await waitFor(async () => expect(await textbox('total_days')).toHaveValue(''))
    await embed()
    await pastAutosave()
    expect(draft(LEAVE), 'after only choosing G2').toMatchObject({ __employeeId: 'G1', total_days: '3' })

    await pick(user, 'Change to G1')
    await waitFor(async () => expect(await textbox('total_days')).toHaveValue('3'))
    expect(screen.getByText('Draft restored')).toBeVisible()

    await pick(user, 'Change to G2')
    await user.type(await textbox('total_days'), '5')
    await pick(user, 'Change to G1')

    await waitFor(async () => expect(await textbox('total_days')).toHaveValue(''))
    await pastAutosave()
    expect(draft(LEAVE), 'the second form, changed').toMatchObject({ __employeeId: 'G2', total_days: '5' })
  })

  it.each(['Pick G2', 'Pick employee'])('keeps the unfinished form through a cleared picker and %s', async (next) => {
    saveDraft(LEAVE, { total_days: '3', __employeeId: 'G1' })
    const user = userEvent.setup()
    // Opened without an employee, so the draft names one.
    open(LEAVE)
    await waitFor(async () => expect(await textbox('total_days')).toHaveValue('3'))

    await pick(user, 'Clear employee')
    await screen.findByRole('button', { name: 'Pick employee' })
    await pastAutosave()
    expect(draft(LEAVE), 'after clearing').toMatchObject({ __employeeId: 'G1', total_days: '3' })
    await pick(user, next)
    await embed()
    await pastAutosave()

    expect(draft(LEAVE), 'after the next pick').toMatchObject({ __employeeId: 'G1', total_days: '3' })
    expect(await textbox('total_days')).toHaveValue(next === 'Pick G2' ? '' : '3')
  })

  it('offers the form again after a refresh when its employee was picked after clearing another', async () => {
    const user = userEvent.setup()
    const first = open(LEAVE, '?employee_id=G1')
    await embed()
    await pick(user, 'Clear employee')
    await user.type(await textbox('total_days'), '6')
    await pick(user, 'Pick G2')
    await pastAutosave()
    const { search, state } = router.at
    first.unmount()

    open(LEAVE, search, newClient(), state as object)
    await waitFor(async () => expect(await textbox('total_days')).toHaveValue('6'))
    expect(screen.getByText('Draft restored')).toBeVisible()
    expect(draft(LEAVE)).toMatchObject({ __employeeId: 'G2', total_days: '6' })
  })

  /** A sick note handed over by Intake, on a leave form that can hold it. */
  function intakeScan(): object {
    vi.mocked(api.getTemplateFields).mockImplementation(async (id) => ({
      meta: {}, needs_manager: false, needs_submitter: false,
      fields: [...FIELDS[id]!, field('leave_type', 'select', ['Annual Leave', 'Sick Leave'])],
      attachment_slots: [{ key: 'medical_certificate', label_en: 'Certificate', label_ar: 'شهادة', required: false }],
    }) as never)
    return {
      injectedExtraction: { document_type: 'sick_leave', fields: { total_days: '4' } },
      injectedAttachment: { slotKey: 'medical_certificate', staged: { token: 'scan-1', filename: 'certificate.pdf', size: 9 } },
    }
  }
  const scanAttached = { slots: { medical_certificate: { token: 'scan-1' } } }

  it.each([
    ['no leave type', {}],
    ['an empty leave type', { leave_type: '' }],
    ['a sick leave', { leave_type: 'Sick Leave' }],
  ])('puts a scan from Intake on top of the same employee\u2019s unfinished form with %s', async (_, kind) => {
    saveDraft(LEAVE, { total_days: '9', ...kind, __employeeId: 'G1' })
    const view = open(LEAVE, '?employee_id=G1', newClient(), intakeScan())
    await embed()

    expect(await textbox('total_days'), 'the unfinished form').toHaveValue('9')
    expect(screen.getByText('Draft restored')).toBeVisible()
    view.unmount()
    expect(draft(LEAVE)).toMatchObject({ total_days: '9', leave_type: 'Sick Leave', __attachments: scanAttached })
  })

  it.each(['matched by Intake', 'picked by the officer'])('gives a sick note its own form beside an unfinished annual leave, employee %s', async (how) => {
    const picked = how === 'picked by the officer'
    saveDraft(LEAVE, { total_days: '14', leave_type: 'Annual Leave', ...(picked ? {} : { __employeeId: 'G1' }) })
    const before = draft(LEAVE)
    const user = userEvent.setup()
    open(LEAVE, picked ? '' : '?employee_id=G1', newClient(), intakeScan())
    if (picked) await user.click(await screen.findByRole('button', { name: 'Pick employee' }))
    await embed()
    await pastAutosave()

    expect(draft(LEAVE), 'the annual leave').toEqual(before)
    expect(await textbox('total_days')).toHaveValue('')

    await user.type(await textbox('total_days'), '4')
    await pastAutosave()
    expect(draft(LEAVE), 'the sick note, changed').toMatchObject({
      total_days: '4', leave_type: 'Sick Leave', __employeeId: 'G1', __attachments: scanAttached,
    })
  })

  it('leaves the next employee\u2019s unfinished form as it was when the scan comes along', async () => {
    saveDraft(LEAVE, { total_days: '9', leave_type: 'Sick Leave', __employeeId: 'G2' })
    const before = draft(LEAVE)
    const user = userEvent.setup()
    open(LEAVE, '?employee_id=G1', newClient(), intakeScan())
    await embed()

    await pick(user, 'Change to G2')
    await waitFor(async () => expect(await textbox('total_days')).toHaveValue('9'))
    await embed()
    await pastAutosave()
    expect(draft(LEAVE), 'G2, nothing typed').toEqual(before)

    await pick(user, 'Change to G1')
    await embed()
    await save(user, 'done')
    expect(vi.mocked(api.generateDocument).mock.calls.at(-1)![0]).toMatchObject({
      employee_id: 'G1', attachments: [{ slot_key: 'medical_certificate', staged_token: 'scan-1' }],
    })
  })

  it('keeps the next employee\u2019s own certificate, and the scan for the one it belongs to', async () => {
    const own = { slots: { medical_certificate: { kind: 'staged', token: 'own-2', filename: 'own.pdf', size: 5 } }, extras: [] }
    saveDraft(LEAVE, { total_days: '9', leave_type: 'Sick Leave', __employeeId: 'G2', __attachments: own })
    const user = userEvent.setup()
    open(LEAVE, '?employee_id=G1', newClient(), intakeScan())
    await embed()

    await pick(user, 'Change to G2')
    await waitFor(async () => expect(await textbox('total_days')).toHaveValue('9'))
    await user.type(await textbox('total_days'), '1')
    await pastAutosave()
    expect(draft(LEAVE), 'G2, changed').toMatchObject({ total_days: '91', __employeeId: 'G2', __attachments: own })
    await save(user, 'done')
    expect(vi.mocked(api.generateDocument).mock.calls.at(-1)![0]).toMatchObject({
      employee_id: 'G2', attachments: [{ slot_key: 'medical_certificate', staged_token: 'own-2' }],
    })
    await user.click(screen.getByRole('button', { name: 'Fields' }))

    await pick(user, 'Change to G1')
    await embed()
    await user.click(previewButton())
    await waitFor(() => expect(vi.mocked(api.generateDocument).mock.calls.at(-1)![0]).toMatchObject({
      employee_id: 'G1', attachments: [{ slot_key: 'medical_certificate', staged_token: 'scan-1' }],
    }))
  })

  it.each(['filed', 'changed'])('does not take a %s scan form to the next employee', async (state) => {
    const user = userEvent.setup()
    open(LEAVE, '?employee_id=G1', newClient(), intakeScan())
    await embed()
    if (state === 'filed') {
      await save(user, 'done')
      await user.click(screen.getByRole('button', { name: 'Fields' }))
    } else await user.type(await textbox('total_days'), '4')

    await pick(user, 'Change to G2')
    await embed()
    await user.type(await textbox('total_days'), '2')
    await pastAutosave()

    expect(draft(LEAVE)).toMatchObject({ total_days: '2', __employeeId: 'G2' })
    expect(draft(LEAVE).__attachments, 'no certificate of the other employee').toEqual({ slots: {}, extras: [] })
  })

  it('opens a revision afresh after its earlier save and a visit to another employee', async () => {
    vi.mocked(api.getBook).mockResolvedValue({ id: 12, versions: [{ id: 1 }], approval_state: 'none' } as never)
    vi.mocked(api.getBookVersionFields).mockResolvedValue({ fields: { iban: 'FILED' }, employees: [] })
    const user = userEvent.setup()
    open(SALARY, '?employee_id=G1&revise=12')
    await waitFor(async () => expect(await textbox('iban')).toHaveValue('FILED'))
    await user.click(previewButton())
    await waitFor(() => expect(jobs.has('job-1')).toBe(true))
    finishJob('job-1', 'done')
    await user.click(await screen.findByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(jobs.has('job-2')).toBe(true))
    // A filed record, so the revision is over.
    act(() => jobs.get('job-2')?.({
      job_id: 'job-2', status: 'done', book_id: 12, documents: [{ role: 'primary', document_id: 9, ref_number: 'R/12' }],
    } as JobStatusResponse))
    await user.click(screen.getByRole('button', { name: 'Fields' }))
    await pick(user, 'Change to G2')
    await pick(user, 'Change to G1')
    await user.type(await textbox('iban'), 'MINE')
    await pastAutosave()

    act(() => { void router.go(`${serviceHref(SALARY)}?employee_id=G1&revise=12`) })
    await waitFor(async () => expect(await textbox('iban')).toHaveValue('FILED'))
    await pastAutosave()

    expect(draft(SALARY), 'the unfinished form').toMatchObject({ iban: 'MINE' })
  })

  it('keeps another employee\u2019s unfinished form until the scan\u2019s form is changed', async () => {
    saveDraft(LEAVE, { total_days: '9', __employeeId: 'G2' })
    const scan = intakeScan()
    const first = open(LEAVE, '?employee_id=G1', newClient(), scan)
    await embed()
    await pastAutosave()
    first.unmount()
    expect(draft(LEAVE), 'nothing changed').toMatchObject({ total_days: '9', __employeeId: 'G2' })

    const user = userEvent.setup()
    const second = open(LEAVE, '?employee_id=G1', newClient(), scan)
    await embed()
    await user.type(await textbox('total_days'), '4')
    second.unmount()
    expect(draft(LEAVE)).toMatchObject({ total_days: '4', __employeeId: 'G1', __attachments: scanAttached })
  })

  it('takes an unmatched scan to the employee picked for it, past another\u2019s unfinished form', async () => {
    saveDraft(LEAVE, { total_days: '9', __employeeId: 'G1' })
    const user = userEvent.setup()
    open(LEAVE, '', newClient(), intakeScan())

    await user.click(await screen.findByRole('button', { name: 'Pick G2' }))
    await embed()
    await save(user, 'done')

    expect(vi.mocked(api.generateDocument).mock.calls.at(-1)![0]).toMatchObject({
      employee_id: 'G2', attachments: [{ slot_key: 'medical_certificate', staged_token: 'scan-1' }],
    })
    expect(draft(LEAVE), 'the unfinished form').toMatchObject({ total_days: '9', __employeeId: 'G1' })
  })

  it('keeps a certificate handed over by Intake when the officer leaves before typing', async () => {
    const user = userEvent.setup()
    const first = open(LEAVE, '?employee_id=G1', newClient(), intakeScan())
    await embed()
    first.unmount()

    expect(draft(LEAVE)).toMatchObject({
      leave_type: 'Sick Leave', __attachments: { slots: { medical_certificate: { token: 'scan-1' } } },
    })
    expect(draft(LEAVE).total_days || '', 'a value the officer never accepted').toBe('')

    open(LEAVE, '?employee_id=G1')
    await embed()
    await save(user, 'done')
    expect(vi.mocked(api.generateDocument).mock.calls.at(-1)![0].attachments).toEqual([
      expect.objectContaining({ slot_key: 'medical_certificate', staged_token: 'scan-1' }),
    ])
    expect(window.localStorage.getItem(draftKeyFor(LEAVE)), 'filed form').toBeNull()
  })

  it('reads the template list again on a new visit, even while the old one counts as fresh', async () => {
    saveDraft(BOOK, { subject: 'Old letter', __template: 'Tools.docx', __classification: '1/2' })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
    client.setQueryData(['word-templates'], [{ name: 'Tools.docx', kind: 'custom' }], { updatedAt: Date.now() - 1_000 })
    const user = userEvent.setup()
    open(BOOK, '', client)
    await screen.findByText('Draft restored')
    await pastAutosave()

    // Without that read the restored name would wait for good, with no Retry.
    await user.click(screen.getByRole('button', { name: en.application.startWord }))

    await waitFor(() => expect(api.createWordBook).toHaveBeenCalled())
    expect(vi.mocked(api.createWordBook).mock.calls[0]![0].template_name).toBe('Tools.docx')
  })

  it('submits on the chosen template once the list loads on retry', async () => {
    saveDraft(BOOK, { subject: 'Old letter', __template: 'Tools.docx', __classification: '1/2' })
    vi.mocked(api.listWordTemplates).mockRejectedValueOnce(new ApiError(500, 'SERVER_ERROR', 'no'))
    const user = userEvent.setup()
    open(BOOK)

    await user.click(await screen.findByRole('button', { name: en.common.retry }))
    await waitFor(() => expect(screen.queryByRole('button', { name: en.common.retry })).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: en.application.startWord }))

    await waitFor(() => expect(api.createWordBook).toHaveBeenCalled())
    expect(vi.mocked(api.createWordBook).mock.calls[0]![0].template_name).toBe('Tools.docx')
  })
})
