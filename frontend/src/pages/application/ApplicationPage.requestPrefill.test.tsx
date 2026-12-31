/** Accepted employee requests in the real Services form: no draft blending, one seed, refresh-safe. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, type RenderResult } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { UseFormReturn } from 'react-hook-form'

import type * as ApiModule from '@/lib/api'
import { api, type JobStatusResponse, type SessionUser } from '@/lib/api'
import { AuthContext, type AuthContextValue } from '@/lib/authContext'
import { adoptDraftOwner, draftKeyFor, endDraftSession, saveDraft } from '@/lib/formDrafts'
import en from '@/locales/en.json'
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
      getFormPapers: vi.fn(async () => ({ protect_only: false, forms: {} })),
    },
  }
})
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ isLoading: false, has: () => true }) }))
// Keeps unknown keys, so the form holds everything it is seeded with.
vi.mock('@/lib/applicationFormSchema', () => ({ buildZodSchema: () => z.looseObject({ subject: z.string().optional() }) }))
const controls = vi.hoisted((): { form?: UseFormReturn } => ({}))
vi.mock('@/components/application/TemplateForm', () => ({
  TemplateForm: ({ form, schema }: {
    form: UseFormReturn
    schema: { fields: { id: string; type: string }[] }
  }) => {
    Object.assign(controls, { form })
    return (
      <>
        {schema.fields.map((field) => (
          <label key={field.id}>
            {field.id}
            <input type={field.type === 'date' ? 'date' : 'text'} {...form.register(field.id)} />
          </label>
        ))}
      </>
    )
  },
}))
vi.mock('@/components/application/AttachmentsBlock', () => ({
  AttachmentsBlock: ({ state }: { state: unknown }) => (
    <output data-testid="attachments">{JSON.stringify(state)}</output>
  ),
}))
vi.mock('./EmployeeHeader', () => ({ EmployeeHeader: () => null }))
const jobs = vi.hoisted(() => new Map<string, (job: JobStatusResponse) => void>())
vi.mock('./JobStatus', () => ({
  JobStatus: (props: Parameters<typeof JobStatusModule.JobStatus>[0]) => {
    jobs.set(props.jobId, props.onDone!)
    return null
  },
}))
vi.mock('./DocPreview', () => ({ DocPreview: () => null }))
vi.mock('@/lib/useKeyboardShortcuts', () => ({ useShortcutAction: vi.fn() }))
vi.mock('@/hooks/useEmailBasket', () => ({ useEmailBasket: () => ({ baskets: [] }) }))
vi.mock('@/components/books/SavedRecordActions', () => ({ SavedRecordActions: () => null }))

const OFFICER = { id: 7, role: 'operator', scoped_role: null } as SessionUser
const ROUTE = '/services/demo'
const EMPLOYEE_URL = `${ROUTE}?employee_id=G9004`
const PAPER = 'iban_letter'
const REQUEST_PAPER = {
  slotKey: PAPER,
  staged: { token: 'request-token', filename: 'iban.pdf', size: 42 },
}
const OLD_PAPER = {
  kind: 'staged' as const,
  token: 'old-token',
  filename: 'old.pdf',
  size: 9,
}
const OLD_ATTACHMENTS = { slots: { [PAPER]: OLD_PAPER }, extras: [] }

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  return (
    <>
      <output aria-label="location">{location.pathname + location.search}</output>
      <output aria-label="router state">{JSON.stringify(location.state ?? null)}</output>
    </>
  )
}

type Entry = string | { pathname: string; search?: string; state?: unknown }

function tree(client: QueryClient, entry: Entry): React.JSX.Element {
  return (
    <AuthContext.Provider value={{ user: OFFICER } as AuthContextValue}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>
          <Routes>
            <Route path="/services/:slug?" element={<ApplicationPage />} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>
      </QueryClientProvider>
    </AuthContext.Provider>
  )
}

const newClient = (): QueryClient => new QueryClient({ defaultOptions: { queries: { retry: false } } })

function open(entry: Entry = EMPLOYEE_URL): RenderResult {
  return render(tree(newClient(), entry))
}

function requestEntry(values: Record<string, string>, papers = [REQUEST_PAPER], employeeId = 'G9004'): Entry {
  return {
    pathname: ROUTE,
    search: `?employee_id=${employeeId}`,
    state: { fromRequest: { values, papers, ownerId: OFFICER.id } },
  }
}

const field = (name: string): Promise<HTMLElement> => screen.findByLabelText(name)
const stored = (): string | null => window.localStorage.getItem(draftKeyFor('Demo'))
const storedJson = (): Record<string, unknown> => JSON.parse(stored() ?? 'null') as Record<string, unknown>
const attachments = (): Promise<HTMLElement> => screen.findByTestId('attachments')
const pastAutosave = (): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, 500)))

beforeEach(() => {
  window.localStorage.clear()
  jobs.clear()
  adoptDraftOwner(OFFICER.id)
  vi.mocked(api.listTemplates).mockResolvedValue({
    items: [
      { id: 'Demo', name_en: 'Demo form', name_ar: 'نموذج', category: 'personnel', notifies_employee: false },
    ],
  } as never)
  vi.mocked(api.getSettings).mockResolvedValue({ sms_autosend_enabled: false } as never)
  vi.mocked(api.getEmployeeLookup).mockResolvedValue({
    id: 'G9004',
    name_en: 'Huda Kareem',
    name_ar: 'هدى كريم',
  } as never)
  vi.mocked(api.getTemplateFields).mockResolvedValue({
    meta: {},
    needs_manager: false,
    needs_submitter: false,
    fields: [
      { id: 'bank_name', type: 'text' },
      { id: 'branch', type: 'text' },
      { id: 'start_date', type: 'date' },
    ],
    attachment_slots: [{ key: PAPER, required: false }],
  } as never)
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

const finishJob = (id: string, job: Partial<JobStatusResponse>): void => {
  act(() => jobs.get(id)?.({ job_id: id, documents: [{ role: 'primary' }], ...job } as JobStatusResponse))
}

describe('ApplicationPage accepted request vs. saved draft', () => {
  it('seeds an accepted request once, persists its answers and papers, and restores them after refresh', async () => {
    const view = open(requestEntry({
      bank_name: 'New Bank',
      branch: 'Deira',
      start_date: '2026-01-15',
    }))

    expect(await field('bank_name')).toHaveValue('New Bank')
    expect(await field('branch')).toHaveValue('Deira')
    expect(await field('start_date')).toHaveValue('2026-01-15')
    expect(await attachments()).toHaveTextContent('request-token')

    // Persisted before any edit, with values and papers together, before history state is cleared.
    const draft = storedJson()
    expect(draft).toMatchObject({
      bank_name: 'New Bank',
      branch: 'Deira',
      start_date: '2026-01-15',
      __employeeId: 'G9004',
      __ownerId: OFFICER.id,
      __attachments: {
        slots: {
          [PAPER]: {
            kind: 'staged',
            token: 'request-token',
            filename: 'iban.pdf',
            size: 42,
          },
        },
        extras: [],
      },
    })
    expect(screen.getByLabelText('router state')).not.toHaveTextContent('fromRequest')
    const before = stored()
    await pastAutosave()
    expect(stored()).toBe(before)
    view.unmount()

    // A refresh has no router state; the same employee's draft brings both back.
    open(EMPLOYEE_URL)
    expect(await field('bank_name')).toHaveValue('New Bank')
    expect(await field('branch')).toHaveValue('Deira')
    expect(await field('start_date')).toHaveValue('2026-01-15')
    expect(await attachments()).toHaveTextContent('request-token')
    expect(screen.getByText(en.application.draft.restored)).toBeVisible()
    expect(stored()).toBe(before)
  })

  it('keeps both choices through refresh until the operator answers', async () => {
    saveDraft('Demo', { bank_name: 'Old Bank', __employeeId: 'G9004' })
    const view = open(requestEntry({ bank_name: 'New Bank' }))
    await screen.findByText(en.application.draft.requestConflict)
    const state = JSON.parse(screen.getByLabelText('router state').textContent ?? 'null')
    view.unmount()
    open({ pathname: ROUTE, search: '?employee_id=G9004', state })
    await userEvent.click(await screen.findByRole('button', { name: en.application.draft.requestStart }))
    expect(await field('bank_name')).toHaveValue('New Bank')
    expect(await attachments()).toHaveTextContent('request-token')
    expect(screen.getByLabelText('router state')).not.toHaveTextContent('fromRequest')
  })

  it('does not prefill another operator’s request from browser history', async () => {
    const fromRequest = { ownerId: 23, values: { bank_name: 'Private Bank' }, papers: [REQUEST_PAPER] }
    open({ pathname: ROUTE, search: '?employee_id=G9004', state: { fromRequest } })
    expect(await field('bank_name')).toHaveValue('')
    expect(await attachments()).not.toHaveTextContent('request-token')
    expect(screen.getByLabelText('router state')).not.toHaveTextContent('fromRequest')
  })

  it('asks before replacing a saved draft and resumes it without blending the request', async () => {
    saveDraft('Demo', {
      bank_name: 'Old Bank',
      branch: 'Deira',
      __employeeId: 'G9004',
      __attachments: OLD_ATTACHMENTS,
    })
    const before = stored()
    const user = userEvent.setup()
    open(requestEntry({ bank_name: 'New Bank', start_date: '2026-01-15' }))

    expect(await screen.findByText(en.application.draft.requestConflict)).toBeVisible()
    expect(screen.queryByLabelText('bank_name')).not.toBeInTheDocument()
    expect(stored()).toBe(before)

    await user.click(screen.getByRole('button', { name: en.application.draft.requestResume }))
    expect(await field('bank_name')).toHaveValue('Old Bank')
    expect(await field('branch')).toHaveValue('Deira')
    expect(await field('start_date')).toHaveValue('')
    expect(await attachments()).toHaveTextContent('old-token')
    expect(await attachments()).not.toHaveTextContent('request-token')
    await pastAutosave()
    expect(stored()).toBe(before)
  })

  it('replaces the saved draft with the request only when chosen, without old values or papers', async () => {
    saveDraft('Demo', {
      bank_name: 'Old Bank',
      branch: 'Deira',
      __employeeId: 'G9004',
      __attachments: OLD_ATTACHMENTS,
    })
    const user = userEvent.setup()
    open(requestEntry({ bank_name: 'New Bank', start_date: '2026-01-15' }))

    await user.click(await screen.findByRole('button', { name: en.application.draft.requestStart }))
    expect(await field('bank_name')).toHaveValue('New Bank')
    expect(await field('branch')).toHaveValue('')
    expect(await field('start_date')).toHaveValue('2026-01-15')
    expect(await attachments()).toHaveTextContent('request-token')
    expect(await attachments()).not.toHaveTextContent('old-token')

    const draft = storedJson()
    expect(draft).toMatchObject({ bank_name: 'New Bank', start_date: '2026-01-15', __employeeId: 'G9004' })
    expect(stored()).not.toContain('Deira')
    expect(stored()).not.toContain('old-token')
    expect(JSON.stringify(draft.__attachments)).toContain('request-token')
  })

  it('resumes a draft kept for another employee without overwriting it or the request', async () => {
    saveDraft('Demo', {
      bank_name: 'G9007 Bank',
      branch: 'Ajman',
      __employeeId: 'G9007',
      __attachments: OLD_ATTACHMENTS,
    })
    const before = stored()
    const user = userEvent.setup()
    open(requestEntry({ bank_name: 'New Bank' }))

    expect(await screen.findByText(en.application.draft.requestConflict)).toBeVisible()
    expect(stored()).toBe(before)

    await user.click(screen.getByRole('button', { name: en.application.draft.requestResume }))
    expect(await field('bank_name')).toHaveValue('G9007 Bank')
    expect(await field('branch')).toHaveValue('Ajman')
    expect(await attachments()).toHaveTextContent('old-token')
    expect(screen.getByLabelText('location')).toHaveTextContent('/services/demo?employee_id=G9007')
    expect(stored()).toBe(before)
  })

  it('keeps an edited request field after saving the form', async () => {
    const user = userEvent.setup()
    open(requestEntry({ bank_name: 'Original Bank', start_date: '2026-01-15' }))
    expect(await field('start_date')).toHaveValue('2026-01-15')

    const preview = screen.getAllByRole('button', { name: 'Preview' })
      .find((button) => button.getAttribute('type') === 'submit')!
    await user.click(preview)
    await waitFor(() => expect(jobs.has('job-1')).toBe(true))
    finishJob('job-1', { status: 'done' })
    await user.click(await screen.findByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(jobs.has('job-2')).toBe(true))
    finishJob('job-2', { status: 'done' })

    await user.click(await screen.findByRole('button', { name: en.application.tabs.fields }))
    expect(await field('start_date')).toHaveValue('2026-01-15')
    act(() => { controls.form!.setValue('start_date', '2026-02-20') })

    await waitFor(() => expect(screen.getByLabelText('start_date')).toHaveValue('2026-02-20'))
    expect(screen.getByLabelText('start_date')).toHaveValue('2026-02-20')
  })
})
