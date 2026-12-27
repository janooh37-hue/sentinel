/** Unfinished Services forms, with the real draft storage. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, type RenderResult } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { UseFormReturn } from 'react-hook-form'

import type * as ApiModule from '@/lib/api'
import { api, type JobStatusResponse, type SessionUser } from '@/lib/api'
import { AuthContext, type AuthContextValue } from '@/lib/authContext'
import { adoptDraftOwner, draftKeyFor, endDraftSession } from '@/lib/formDrafts'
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
      getFormPapers: async () => ({ protect_only: false, forms: {} }),
    },
  }
})
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ isLoading: false, has: () => true }) }))
vi.mock('@/lib/applicationFormSchema', () => ({ buildZodSchema: () => z.object({ subject: z.string().optional() }) }))
vi.mock('@/components/application/TemplateForm', () => ({
  TemplateForm: ({ form, onClassificationChange }: {
    form: UseFormReturn
    onClassificationChange: (code: string) => void
  }) => (
    <>
      <label>Subject<input {...form.register('subject')} /></label>
      <button type="button" onClick={() => onClassificationChange('1/2')}>Set classification</button>
    </>
  ),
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

const OFFICER = { id: 7, role: 'operator', scoped_role: null } as SessionUser
const OTHER = { ...OFFICER, id: 8 }

function tree(client: QueryClient, user: SessionUser, route: string): React.JSX.Element {
  return (
    <AuthContext.Provider value={{ user } as AuthContextValue}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[route]}>
          <Routes>
            <Route path="/services/:slug?" element={<ApplicationPage />} />
            <Route path="/books/:id/word" element={<div>Word session</div>} />
          </Routes>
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
    ],
  } as never)
  vi.mocked(api.getSettings).mockResolvedValue({ sms_autosend_enabled: false } as never)
  vi.mocked(api.getTemplateFields).mockImplementation(async (id) => ({
    meta: {},
    needs_manager: false,
    needs_submitter: false,
    fields: id === 'General Book' ? [{ id: 'body', type: 'arabic_rich_full' }] : [],
    attachment_slots: [],
  }) as never)
  let job = 0
  vi.mocked(api.generateDocument).mockImplementation(async () => ({ job_id: `job-${++job}` }))
  vi.mocked(api.createWordBook).mockResolvedValue({ book_id: 99 } as never)
})

afterEach(() => {
  endDraftSession()
  vi.clearAllMocks()
})

async function startSave(user: UserEvent): Promise<void> {
  const preview = screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!
  await user.click(preview)
  await waitFor(() => expect(jobs.has('job-1')).toBe(true))
  act(() => jobs.get('job-1')?.({ job_id: 'job-1', status: 'done', documents: [{ role: 'primary' }] } as JobStatusResponse))
  await user.click(await screen.findByRole('button', { name: 'Save to Records' }))
  await waitFor(() => expect(jobs.has('job-2')).toBe(true))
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

    await user.click(screen.getByRole('button', { name: en.application.startWord }))

    expect(await screen.findByText('Word session')).toBeVisible()
    await pastAutosave()
    expect(stored('General Book')).toBeNull()
  })
})
