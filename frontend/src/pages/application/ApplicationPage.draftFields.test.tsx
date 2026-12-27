/** Unfinished forms with the real field controls and the real draft storage. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, type RenderResult } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ApiModule from '@/lib/api'
import { api, type JobStatusResponse, type SessionUser } from '@/lib/api'
import { AuthContext, type AuthContextValue } from '@/lib/authContext'
import type * as AuthModule from '@/lib/authContext'
import { adoptDraftOwner, draftKeyFor, endDraftSession, saveDraft } from '@/lib/formDrafts'
import { serviceHref } from '@/lib/quickActions'
import en from '@/locales/en.json'
import { ApplicationPage } from './ApplicationPage'

const SAVED_SIG = 'data:image/png;base64,SAVED'
const DRAWN_SIG = 'data:image/png;base64,DRAWN'
const OFFICER = vi.hoisted(() => ({ id: 7, role: 'operator', scoped_role: null }))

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
      getEmployeeSignature: async () => ({ dataUrl: 'data:image/png;base64,SAVED', updatedAt: null }),
      listSubmitters: async () => [],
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
    <button type="button" onClick={() => onUse('data:image/png;base64,DRAWN', false)}>Use drawn signature</button>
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
  EmployeeHeader: ({ selectedId, onSelect }: { selectedId: string | null; onSelect?: (id: string) => void }) =>
    selectedId ? null : <button type="button" onClick={() => onSelect?.('G1')}>Pick employee</button>,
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
const field = (id: string, type: string) => ({ id, type, label_en: id, label_ar: id, required: false })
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
}

const newClient = (): QueryClient => new QueryClient({ defaultOptions: { queries: { retry: false } } })

function open(template: string, search = '', client = newClient()): RenderResult {
  return render(
    <AuthContext.Provider value={{ user: OFFICER as SessionUser } as AuthContextValue}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`${serviceHref(template)}${search}`]}>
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

const finishJob = (id: string, status: 'done' | 'failed'): void => {
  act(() => jobs.get(id)?.({ job_id: id, status, documents: [{ role: 'primary' }] } as JobStatusResponse))
}

async function save(user: ReturnType<typeof userEvent.setup>, status: 'done' | 'failed'): Promise<void> {
  await user.click(screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!)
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
      category: id === LEAVE || id === SALARY ? 'personnel' : 'admin',
    })),
  } as never)
  vi.mocked(api.getTemplateFields).mockImplementation(async (id) => ({
    meta: {}, needs_manager: false, needs_submitter: false, attachment_slots: [], fields: FIELDS[id],
  }) as never)
  let job = 0
  vi.mocked(api.generateDocument).mockImplementation(async () => ({ job_id: `job-${++job}` }))
  vi.mocked(api.createWordBook).mockResolvedValue({ book_id: 99 } as never)
  vi.mocked(api.listWordTemplates).mockResolvedValue([{ name: 'Tools.docx', kind: 'custom' }] as never)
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
})
