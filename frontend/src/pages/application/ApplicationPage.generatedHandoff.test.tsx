import { createContext, type ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import i18n from 'i18next'
import { z } from 'zod'
import type { UseFormReturn } from 'react-hook-form'
import type { AttachmentsState } from '@/components/application/attachmentsState'
import { toast } from '@/lib/toast'

import en from '@/locales/en.json'
import type * as ApiModule from '@/lib/api'
import type * as EmployeeHeaderModule from './EmployeeHeader'
import type { JobStatusResponse } from '@/lib/api'
import { api, ApiError } from '@/lib/api'
import { ApplicationPage } from './ApplicationPage'
import { messageTemplatesApi } from '@/lib/messageTemplates'
import type * as MessageTemplatesModule from '@/lib/messageTemplates'
import { clearDraft, loadDraft, saveDraft, settleDraftJob } from '@/lib/formDrafts'

const jobStatusState = vi.hoisted(() => ({
  handlers: new Map<string, (job: JobStatusResponse) => void>(),
  failures: new Map<string, (job: JobStatusResponse) => void>(),
  stopped: new Map<string, () => void>(),
}))

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn(), loading: vi.fn(() => 'loading-toast'), dismiss: vi.fn() },
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>()
  return {
    ...actual,
    api: {
      listTemplates: vi.fn(),
      getEmployeeLookup: vi.fn(),
      getSettings: vi.fn(),
      getFormPapers: vi.fn(),
      getTemplateFields: vi.fn(),
      generateDocument: vi.fn(),
      getBook: vi.fn(),
      getBookVersionFields: vi.fn(),
      createWordBook: vi.fn(),
      listBookClassifications: vi.fn().mockResolvedValue({ items: [] }),
    },
    apiErrorMessage: (error: unknown) => String(error),
  }
})
vi.mock('@/lib/messageTemplates', async (importOriginal) => {
  const actual = await importOriginal<typeof MessageTemplatesModule>()
  return {
    ...actual,
    messageTemplatesApi: {
      ...actual.messageTemplatesApi,
      preview: vi.fn().mockResolvedValue({
        event: 'leave_permit',
        language: 'en',
        timing: 'on_approval',
        text: { en: 'Employee message before approval', ar: 'رسالة الموظف قبل الاعتماد' },
        segments: { en: 1, ar: 1 },
        default_enabled: true,
      }),
    },
  }
})
vi.mock('@/lib/authContext', () => ({
  AuthContext: createContext({ user: { id: 8, role: 'operator' } }),
}))
const capState = vi.hoisted(() => ({ denied: new Set<string>() }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: new Set(),
    isLoading: false,
    has: (cap: string) => !capState.denied.has(cap),
  }),
}))
vi.mock('@/lib/applicationFormSchema', () => ({
  buildZodSchema: () => z.object({}).passthrough(),
}))
vi.mock('./JobStatus', () => ({
  JobStatus: ({ jobId, onDone, onFailed, onPollingStopped, onExitPreview }: {
    jobId: string
    onDone: (job: JobStatusResponse) => void
    onFailed: (job: JobStatusResponse) => void
    onPollingStopped: () => void
    onExitPreview?: () => void
  }) => {
    jobStatusState.handlers.set(jobId, onDone)
    jobStatusState.failures.set(jobId, onFailed)
    jobStatusState.stopped.set(jobId, onPollingStopped)
    return <div data-testid={`job-status-${jobId}`}>
      {onExitPreview && <button onClick={onExitPreview}>Stop waiting for preview</button>}
    </div>
  },
}))
vi.mock('@/components/application/TemplateForm', () => ({
  TemplateForm: ({ templateId, form, onClassificationChange }: { templateId: string; form: UseFormReturn; onClassificationChange: (code: string) => void }) => {
    return (
      <div data-testid="template-form">
        {['General Book', 'Report'].includes(templateId) && <input aria-label="Subject" {...form.register('subject')} />}
        {templateId === 'Demo' && <input aria-label="Notes" {...form.register('notes')} />}
        <button type="button" onClick={() => onClassificationChange('5/1')}>Set classification</button>
      </div>
    )
  },
}))
vi.mock('@/components/application/AttachmentsBlock', () => ({
  AttachmentsBlock: ({ state, onChange }: { state: AttachmentsState; onChange: (value: AttachmentsState) => void }) => (
    <button
      type="button"
      onClick={() => onChange({
        ...state,
        extras: [...state.extras, { kind: 'staged', token: 'upload-token', filename: 'evidence.pdf', size: 42 }],
      })}
    >
      Add test attachment ({state.extras.length})
    </button>
  ),
}))
const mobile = vi.hoisted(() => ({ value: false }))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => mobile.value }))

vi.mock('./EmployeeHeader', async (importOriginal) => {
  const { EmployeeHeader } = await importOriginal<typeof EmployeeHeaderModule>()
  return {
    EmployeeHeader: (props: ComponentProps<typeof EmployeeHeader>) => props.onSelect ? (
      <button type="button" onClick={() => props.onSelect?.('G2')}>Switch employee</button>
    ) : <EmployeeHeader {...props} />,
  }
})
vi.mock('@/lib/formDrafts', () => ({
  clearAllDrafts: vi.fn(),
  clearDraft: vi.fn(),
  draftVersion: vi.fn(() => null),
  loadDraft: vi.fn(() => null),
  markDraft: vi.fn(),
  markDraftSent: vi.fn(),
  saveDraft: vi.fn(() => 'written'),
  settleDraftJob: vi.fn(),
  unmarkDraft: vi.fn(),
}))
vi.mock('@/lib/useKeyboardShortcuts', () => ({
  useShortcutAction: vi.fn(),
}))
vi.mock('@/hooks/useEmailBasket', () => ({
  useEmailBasket: () => ({ baskets: [] }),
}))
vi.mock('@/components/books/SavedRecordActions', () => ({
  SavedRecordActions: ({ bookId }: { bookId: number }) => (
    <div data-testid="saved-actions">saved:{bookId}</div>
  ),
}))

const mockedApi = vi.mocked(api)

function completedPreviewJob(jobId: string): JobStatusResponse {
  return {
    job_id: jobId,
    status: 'done',
    book_id: null,
    documents: [{ role: 'primary', document_id: 7, ref_number: 'DRAFT' }],
  } as JobStatusResponse
}

function completedSavedJob(jobId: string): JobStatusResponse {
  return {
    job_id: jobId,
    status: 'done',
    book_id: 42,
    documents: [{ role: 'primary', document_id: 99, ref_number: 'REF-42' }],
  } as JobStatusResponse
}

function renderPage(route = '/services/demo?employee_id=G1') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>
        <Routes>
          <Route path="/services/:slug?" element={<ApplicationPage />} />
          <Route path="/books/:id/word" element={<div>Word session</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function startPendingSave(user: UserEvent) {
  await waitFor(() => expect(screen.getAllByRole('button', { name: /^Preview$/ })
    .some((button) => !button.hasAttribute('disabled'))).toBe(true))
  const preview = screen.getAllByRole('button', { name: /^Preview$/ })
    .filter((button) => !button.hasAttribute('disabled')).pop()!
  await user.click(preview)
  await waitFor(() => expect(jobStatusState.handlers.has('job-1')).toBe(true))
  await act(async () => jobStatusState.handlers.get('job-1')?.(completedPreviewJob('job-1')))
  await user.click(await screen.findByRole('button', { name: /^Save to Records$/ }))
  await waitFor(() => expect(jobStatusState.handlers.has('job-2')).toBe(true))
  expect(toast.loading).toHaveBeenCalledWith(en.application.toast.saving)
}

beforeEach(async () => {
  mobile.value = false
  capState.denied.clear()
  await i18n.addResourceBundle('en', 'translation', en, true, true)
  await i18n.changeLanguage('en')
  jobStatusState.handlers.clear()
  jobStatusState.failures.clear()
  jobStatusState.stopped.clear()
  mockedApi.listTemplates.mockResolvedValue({
    items: [
      {
        id: 'Demo',
        name_en: 'Demo form',
        name_ar: 'نموذج تجريبي',
        category: 'personnel',
        notifies_employee: true,
      },
    ],
  } as never)
  mockedApi.getEmployeeLookup.mockResolvedValue({
    id: 'G1',
    name_en: 'Employee One',
    name_ar: null,
  } as never)
  mockedApi.getSettings.mockResolvedValue({ sms_autosend_enabled: true } as never)
  vi.mocked(messageTemplatesApi.preview).mockResolvedValue({
    event: 'leave_permit',
    language: 'en',
    timing: 'on_approval',
    text: { en: 'Employee message before approval', ar: 'رسالة الموظف قبل الاعتماد' },
    segments: { en: 1, ar: 1 },
    default_enabled: true,
  })
  mockedApi.getFormPapers.mockResolvedValue({ protect_only: false, forms: {} })
  mockedApi.getTemplateFields.mockResolvedValue({
    meta: {},
    needs_manager: false,
    needs_submitter: false,
    fields: [],
    attachment_slots: [],
  } as never)
  let generation = 0
  mockedApi.generateDocument.mockImplementation(async () => ({ job_id: `job-${++generation}` }))
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('ApplicationPage generated handoff reset', () => {
  it('keeps the employee identified while reviewing a generated form on the phone', async () => {
    mobile.value = true
    mockedApi.getEmployeeLookup.mockImplementation(async (id) => ({
      id,
      name_en: id === 'G1' ? 'Salim Rashid Al Nuaimi' : 'Salim Rashid Al Mazrouei',
      name_ar: null,
    } as never))
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('textbox', { name: 'Notes' })
    await user.click(screen.getByRole('button', { name: 'Switch employee' }))
    const preview = screen.getAllByRole('button', { name: 'Preview' }).find((b) => b.getAttribute('type') === 'submit')!
    await user.click(preview)

    expect(await screen.findByText('Salim Rashid Al Mazrouei')).toBeVisible()
    expect(screen.getByText('G2')).toBeVisible()
    expect(screen.queryByText('Salim Rashid Al Nuaimi')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change' })).not.toBeInTheDocument()
  })

  it('returns from an unreachable preview without losing fields or submitting again', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(await screen.findByRole('textbox', { name: 'Notes' }), 'Keep this')
    await user.click(screen.getAllByRole('button', { name: 'Preview' }).find((b) => b.getAttribute('type') === 'submit')!)
    await user.click(await screen.findByRole('button', { name: 'Stop waiting for preview' }))
    expect(await screen.findByRole('textbox', { name: 'Notes' })).toHaveValue('Keep this')
    expect(mockedApi.generateDocument).toHaveBeenCalledTimes(1)
  })

  it.each(['pending', 'saved'])('resumes the first employee selected after entering notes (%s autosave)', async (state) => {
    const page = renderPage('/services/demo')
    const notes = await screen.findByRole('textbox', { name: 'Notes' })
    fireEvent.change(notes, { target: { value: 'Check dates' } })
    if (state === 'saved') {
      await waitFor(() => expect(saveDraft).toHaveBeenCalledWith('Demo', expect.objectContaining({ notes: 'Check dates' })))
    }
    fireEvent.click(screen.getByRole('button', { name: 'Switch employee' }))
    const saved = vi.mocked(saveDraft).mock.lastCall?.[1]
    page.unmount()
    // Read twice on a visit: for a waiting job, then to restore.
    vi.mocked(loadDraft).mockReturnValueOnce(saved ?? null).mockReturnValueOnce(saved ?? null)
    renderPage('/services/demo')
    expect(await screen.findByRole('textbox', { name: 'Notes' })).toHaveValue('Check dates')
    const preview = screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!
    expect(preview).toBeEnabled()
    await userEvent.click(preview)
    await waitFor(() => expect(mockedApi.generateDocument).toHaveBeenCalledWith(expect.objectContaining({ employee_id: 'G2' })))
  })

  it.each([
    ['/services/demo', 8, true],
    ['/services/demo', 11, false],
    ['/services/demo?employee_id=G1', 8, false],
  ] as const)('resumes the picker selection only for its operator and employee (%s, %s)', async (route, owner, resume) => {
    const draft = (): Record<string, unknown> => ({
      __ownerId: owner, __employeeId: 'G2', notes: 'In progress',
      __attachments: { slots: {}, extras: [{ kind: 'staged', token: 'upload-token', filename: 'work.pdf', size: 42 }] },
    })
    vi.mocked(loadDraft).mockReturnValueOnce(draft()).mockReturnValueOnce(draft())
    renderPage(route)
    expect(await screen.findByRole('textbox', { name: 'Notes' })).toHaveValue(resume ? 'In progress' : '')
    expect(screen.getByRole('button', { name: `Add test attachment (${resume ? 1 : 0})` })).toBeVisible()
    if (resume) {
      await userEvent.click(screen.getAllByRole('button', { name: 'Preview' }).find((b) => b.getAttribute('type') === 'submit')!)
      await waitFor(() => expect(mockedApi.generateDocument).toHaveBeenCalledWith(expect.objectContaining({ employee_id: 'G2' })))
      expect(mockedApi.generateDocument.mock.calls[0][0].fields).not.toHaveProperty('__ownerId')
    }
  })

  it.each(['fields', 'attachment', 'employee', 'new form'])('does not save the old preview after changing %s', async (change) => {
    const user = userEvent.setup()
    renderPage()
    await user.type(await screen.findByRole('textbox', { name: 'Notes' }), 'Private details')
    await user.click(screen.getByRole('button', { name: 'Add test attachment (0)' }))
    await user.click(screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'submit')!)
    await waitFor(() => expect(jobStatusState.handlers.has('job-1')).toBe(true))
    await act(async () => jobStatusState.handlers.get('job-1')?.(completedPreviewJob('job-1')))
    expect(await screen.findByText('evidence.pdf')).toBeVisible()
    await user.click(screen.getByRole('button', { name: change === 'new form' ? 'New form' : 'Edit fields' }))
    if (change === 'fields') await user.type(screen.getByRole('textbox', { name: 'Notes' }), ' updated')
    if (change === 'attachment') await user.click(screen.getByRole('button', { name: 'Add test attachment (1)' }))
    if (change === 'employee') await user.click(screen.getByRole('button', { name: 'Switch employee' }))
    if (change === 'new form' || change === 'employee') {
      expect(await screen.findByRole('button', { name: 'Add test attachment (0)' })).toBeVisible()
      expect(screen.getByRole('textbox', { name: 'Notes' })).toHaveValue('')
    }
    expect(screen.getAllByRole('button', { name: 'Preview' }).find((button) => button.getAttribute('type') === 'button')).toBeDisabled()
    expect(mockedApi.generateDocument).toHaveBeenCalledTimes(1)
  })

  it('retries a failed form schema in place', async () => {
    mockedApi.getTemplateFields.mockRejectedValueOnce(new Error('Offline'))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: i18n.t('common.retry') }))
    expect(await screen.findByTestId('template-form')).toBeVisible()
    expect(mockedApi.getTemplateFields).toHaveBeenCalledTimes(2)
  })

  it('includes staged attachments in Preview and reuses the same specs on Save', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Add test attachment (0)' }))
    await startPendingSave(user)

    const expected = [{
      slot_key: null,
      source: 'staged',
      staged_token: 'upload-token',
      original_name: 'evidence.pdf',
    }]
    expect(mockedApi.generateDocument).toHaveBeenNthCalledWith(1, expect.objectContaining({
      commit: false,
      attachments: expected,
    }))
    expect(mockedApi.generateDocument).toHaveBeenNthCalledWith(2, expect.objectContaining({
      commit: true,
      attachments: expected,
    }))
  })

  it.each(['General Book', 'Report'])('sends attachments when creating %s in Word', async (templateId) => {
    mockedApi.listTemplates.mockResolvedValue({
      items: [{ id: templateId, name_en: templateId, name_ar: templateId, category: 'admin' }],
    } as never)
    mockedApi.getTemplateFields.mockResolvedValue({
      meta: {},
      fields: templateId === 'Report' ? [] : [{ id: 'body', type: 'arabic_rich_full' }],
      attachment_slots: [],
    } as never)
    mockedApi.createWordBook.mockResolvedValue({ book_id: 99 } as never)
    const user = userEvent.setup()
    renderPage(`/services/${templateId === 'Report' ? 'report' : 'general_book'}`)
    await user.type(await screen.findByRole('textbox', { name: 'Subject' }), 'Package subject')
    await user.click(screen.getByRole('button', { name: 'Set classification' }))
    await user.click(screen.getByRole('button', { name: 'Add test attachment (0)' }))
    await user.click(screen.getByRole('button', { name: en.application.startWord }))

    await waitFor(() => expect(mockedApi.createWordBook).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Package subject',
      attachments: [{
        slot_key: null,
        source: 'staged',
        staged_token: 'upload-token',
        original_name: 'evidence.pdf',
      }],
    })))
    expect(clearDraft).toHaveBeenCalledWith(templateId, 'written')
    expect(await screen.findByText('Word session')).toBeVisible()
  })

  it.each(['General Book', 'Report'])('blocks Word creation of %s when a required attachment is absent', async (templateId) => {
    mockedApi.listTemplates.mockResolvedValue({
      items: [{ id: templateId, name_en: templateId, name_ar: templateId, category: 'admin' }],
    } as never)
    mockedApi.getTemplateFields.mockResolvedValue({
      meta: {},
      fields: templateId === 'Report' ? [] : [{ id: 'body', type: 'arabic_rich_full' }],
      attachment_slots: [{ key: 'proof', label_en: 'Proof', label_ar: 'إثبات', required: true }],
    } as never)
    const user = userEvent.setup()
    renderPage(`/services/${templateId === 'Report' ? 'report' : 'general_book'}`)
    await user.type(await screen.findByRole('textbox', { name: 'Subject' }), 'Package subject')
    await user.click(screen.getByRole('button', { name: 'Set classification' }))
    await user.click(screen.getByRole('button', { name: en.application.startWord }))

    expect(mockedApi.createWordBook).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(i18n.t('application.attachments.requiredHint', { slot: 'Proof' }))
  })

  it('prints on the company form chosen by hand, and by the employee number otherwise', async () => {
    const user = userEvent.setup()
    renderPage()
    const picker = await screen.findByRole('combobox', { name: 'Company form' })
    expect(picker).toHaveAccessibleDescription('Automatic: this one prints on the GSSG form.')
    await user.selectOptions(picker, 'Protect')
    await startPendingSave(user)

    expect(mockedApi.generateDocument).toHaveBeenCalledTimes(2)
    for (const [body] of mockedApi.generateDocument.mock.calls) expect(body.stationery).toBe('protect')
  })

  it('keeps the company form pick, and the text typed just before it, in the draft', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(await screen.findByRole('textbox', { name: 'Notes' }), 'Last words')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Company form' }), 'Protect')
    await waitFor(() => expect(saveDraft).toHaveBeenLastCalledWith('Demo', expect.objectContaining({ notes: 'Last words', __stationery: 'protect' })))
  })

  it('starts a revision from the company form of the version it corrects', async () => {
    const user = userEvent.setup()
    mockedApi.getBook.mockResolvedValue({ id: 42, versions: [{ id: 9 }] } as never)
    mockedApi.getBookVersionFields.mockResolvedValue({ fields: { notes: 'Revised', _stationery: 'gssg' } } as never)
    renderPage('/services/demo?employee_id=G1&revise=42')
    const picker = await screen.findByRole('combobox', { name: 'Company form' })
    await waitFor(() => expect(picker).toHaveValue('gssg'))
    await user.selectOptions(picker, 'Automatic')
    await startPendingSave(user)

    const [body] = mockedApi.generateDocument.mock.calls[0]!
    expect(body.stationery).toBeUndefined()
    expect(body.fields).not.toHaveProperty('_stationery')
  })

  it.each([
    ['Passport Release List', '/services/passport_release_list', { 'Passport Release List': 'gssg' }, 'Automatic: this one prints on the GSSG form.'],
    ['Passport Release List', '/services/passport_release_list', {}, /everyone on the list has a G number/],
    ['Acknowledgment Form', '/services/acknowledgment?employee_id=G1', {}, 'Automatic: this one prints on the Protect form.'],
  ] as const)('names the form %s really prints on (%s)', async (id, route, forms, hint) => {
    mockedApi.getFormPapers.mockResolvedValue({ protect_only: false, forms })
    mockedApi.listTemplates.mockResolvedValue({ items: [{ id, name_en: id, name_ar: id, category: 'admin', notifies_employee: false }] } as never)
    renderPage(route)
    expect(await screen.findByRole('combobox', { name: 'Company form' })).toHaveAccessibleDescription(hint)
  })

  it('names no company before the employee is picked', async () => {
    renderPage('/services/demo')
    const picker = await screen.findByRole('combobox', { name: 'Company form' })
    expect(picker).toHaveAccessibleDescription('')
  })

  it('keeps the company form on screen after the revision is saved', async () => {
    const user = userEvent.setup()
    mockedApi.getBook.mockResolvedValue({ id: 42, versions: [{ id: 9 }] } as never)
    mockedApi.getBookVersionFields.mockResolvedValue({ fields: { notes: 'Revised', _stationery: 'protect' } } as never)
    renderPage('/services/demo?employee_id=G1&revise=42')
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Company form' })).toHaveValue('protect'))
    await startPendingSave(user)
    await act(async () => jobStatusState.handlers.get('job-2')?.(completedSavedJob('job-2')))
    await user.click(screen.getByRole('button', { name: 'Fields' }))
    expect(await screen.findByRole('combobox', { name: 'Company form' })).toHaveValue('protect')
  })

  it('corrects a General Book as a new version of it, for someone who cannot start one', async () => {
    for (const cap of ['books.create', 'books.author', 'books.templates']) capState.denied.add(cap)
    mockedApi.listTemplates.mockResolvedValue({
      items: [{ id: 'General Book', name_en: 'General Book', name_ar: 'General Book', category: 'admin' }],
    } as never)
    mockedApi.getTemplateFields.mockResolvedValue({
      meta: {}, fields: [{ id: 'body', type: 'arabic_rich_full' }], attachment_slots: [],
    } as never)
    mockedApi.getBook.mockResolvedValue({ id: 42, classification_code: '5/1', versions: [{ id: 9 }] } as never)
    mockedApi.getBookVersionFields.mockResolvedValue({ fields: { subject: 'Revised' } } as never)
    renderPage('/services/general_book?revise=42')
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Subject' })).toHaveValue('Revised'))
    expect(screen.queryByRole('button', { name: en.application.startWord })).not.toBeInTheDocument()
    await startPendingSave(userEvent.setup())
    expect(mockedApi.generateDocument).toHaveBeenLastCalledWith(expect.objectContaining({
      commit: true, revise_of_book_id: 42, classification_code: '5/1',
    }))
    expect(mockedApi.createWordBook).not.toHaveBeenCalled()

    await act(async () => jobStatusState.handlers.get('job-2')?.(completedSavedJob('job-2')))
    expect(screen.queryByRole('heading', { level: 1, name: i18n.t('notFound.title') })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: en.application.editFields })).toBeVisible()
    expect(screen.queryByRole('button', { name: en.application.newForm })).not.toBeInTheDocument()
  })

  it('names the person on a returned form the user may no longer choose, and still adds it to an email', async () => {
    mobile.value = true
    mockedApi.getEmployeeLookup.mockRejectedValue(new ApiError(404, 'EMPLOYEE_NOT_FOUND', 'Not found'))
    mockedApi.getBook.mockResolvedValue({ id: 42, versions: [{ id: 9 }] } as never)
    mockedApi.getBookVersionFields.mockResolvedValue({
      fields: { notes: 'Revised' },
      employees: [{ id: 'G1', name_en: 'Moved Person', name_ar: null }],
    })
    const user = userEvent.setup()
    renderPage('/services/demo?employee_id=G1&revise=42')
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Notes' })).toHaveValue('Revised'))
    await startPendingSave(user)
    expect(await screen.findByText('Moved Person')).toBeVisible()
    await act(async () => jobStatusState.handlers.get('job-2')?.(completedSavedJob('job-2')))

    expect(await screen.findByRole('button', { name: en.basket.add })).toBeVisible()
    expect(screen.getByText('Moved Person')).toBeVisible()
    expect(screen.queryByText(en.application.employeePicker.selectedLoadError)).not.toBeInTheDocument()
  })

  it('says when the company form choice did not load, and offers it after a retry', async () => {
    const user = userEvent.setup()
    mockedApi.getFormPapers.mockRejectedValue(new Error('503'))
    renderPage()
    expect(await screen.findByText(/Couldn't load the company form choice/)).toBeVisible()
    mockedApi.getFormPapers.mockResolvedValue({ protect_only: false, forms: {} })
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('combobox', { name: 'Company form' })).toBeVisible()
  })

  it('offers no company form once every form has moved to Protect', async () => {
    mockedApi.getFormPapers.mockResolvedValue({ protect_only: true, forms: {} })
    renderPage()
    await screen.findByRole('textbox', { name: 'Notes' })
    await waitFor(() => expect(mockedApi.getFormPapers).toHaveBeenCalled())
    expect(screen.queryByRole('combobox', { name: 'Company form' })).not.toBeInTheDocument()
  })

  it('allows Preview while required attachment slots are empty', async () => {
    mockedApi.getTemplateFields.mockResolvedValue({
      meta: {},
      fields: [],
      attachment_slots: [{ key: 'proof', label_en: 'Proof', label_ar: 'إثبات', required: true }],
    } as never)
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Preview$/ })
      .some((button) => !button.hasAttribute('disabled'))).toBe(true))
    const preview = screen.getAllByRole('button', { name: /^Preview$/ })
      .filter((button) => !button.hasAttribute('disabled')).pop()!
    await user.click(preview)
    await waitFor(() => expect(mockedApi.generateDocument).toHaveBeenCalledWith(expect.objectContaining({
      commit: false,
      attachments: undefined,
    })))
  })

  it('does not request or render a revision message preview when autosend is disabled', async () => {
    mockedApi.getSettings.mockResolvedValue({ sms_autosend_enabled: false } as never)
    mockedApi.getBook.mockResolvedValue({ versions: [{ id: 9 }] } as never)
    mockedApi.getBookVersionFields.mockResolvedValue({ fields: { notes: 'Revised details' } } as never)
    const user = userEvent.setup()
    renderPage('/services/demo?employee_id=G1&revise=42')
    await waitFor(() => expect(mockedApi.getBookVersionFields).toHaveBeenCalledWith(42, 9))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Preview$/ })
      .some((button) => !button.hasAttribute('disabled'))).toBe(true))
    const previewButton = screen.getAllByRole('button', { name: /^Preview$/ })
      .filter((button) => !button.hasAttribute('disabled')).pop()!
    await user.click(previewButton)
    await waitFor(() => expect(jobStatusState.handlers.has('job-1')).toBe(true))
    await act(async () => jobStatusState.handlers.get('job-1')?.(completedPreviewJob('job-1')))

    expect(screen.getByRole('button', { name: /^Save to Records$/ })).toBeEnabled()
    expect(messageTemplatesApi.preview).not.toHaveBeenCalled()
    expect(screen.queryByText('Employee message before approval')).not.toBeInTheDocument()
    expect(screen.queryByText(i18n.t('msgTemplates.preview.title'))).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: i18n.t('application.notify.label') })).not.toBeInTheDocument()
  })

  it.each([true, false])('previews a revision without a notify switch (message: %s)', async (hasMessage) => {
    mockedApi.getBook.mockResolvedValue({ versions: [{ id: 9 }] } as never)
    mockedApi.getBookVersionFields.mockResolvedValue({ fields: { notes: 'Revised details' } } as never)
    vi.mocked(messageTemplatesApi.preview).mockResolvedValue({
      event: 'leave_permit',
      language: 'en',
      timing: 'on_approval',
      text: hasMessage ? { en: 'Revision approval message', ar: 'رسالة اعتماد التعديل' } : null,
      segments: hasMessage ? { en: 1, ar: 1 } : null,
      default_enabled: true,
    })
    const user = userEvent.setup()
    renderPage('/services/demo?employee_id=G1&revise=42')
    await waitFor(() => expect(mockedApi.getBookVersionFields).toHaveBeenCalledWith(42, 9))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Preview$/ })
      .some((button) => !button.hasAttribute('disabled'))).toBe(true))
    const previewButton = screen.getAllByRole('button', { name: /^Preview$/ })
      .filter((button) => !button.hasAttribute('disabled')).pop()!
    await user.click(previewButton)
    await waitFor(() => expect(jobStatusState.handlers.has('job-1')).toBe(true))
    await act(async () => jobStatusState.handlers.get('job-1')?.(completedPreviewJob('job-1')))

    await waitFor(() => expect(messageTemplatesApi.preview).toHaveBeenCalledWith({
      template_id: 'Demo',
      employee_id: 'G1',
      fields: { notes: 'Revised details' },
      revise_of_book_id: 42,
    }))
    expect(await screen.findByText(
      hasMessage ? 'Revision approval message' : i18n.t('msgTemplates.preview.empty'),
    )).toBeVisible()
    expect(screen.queryByRole('switch', { name: i18n.t('application.notify.label') })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Save to Records$/ })).toBeEnabled()
  })

  it('shows the localized existing-record message when the leave is already issued', async () => {
    mockedApi.generateDocument.mockRejectedValueOnce(
      new ApiError(422, 'LEAVE_ALREADY_ISSUED', 'This leave is already issued on record HR-1', {
        ref_number: 'HR-1',
        book_id: 1,
      }),
    )
    const user = userEvent.setup()
    renderPage()

    await waitFor(() =>
      expect(
        screen
          .getAllByRole('button', { name: /^Preview$/ })
          .some((button) => !button.hasAttribute('disabled')),
      ).toBe(true),
    )
    const previewButton = screen
      .getAllByRole('button', { name: /^Preview$/ })
      .filter((button) => !button.hasAttribute('disabled'))
      .pop()
    await user.click(previewButton!)

    const message = en.application.leaveAlreadyIssuedNoRef
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(toast.error).toHaveBeenCalledWith(message, { reference: 'HR-1' })
    expect(screen.queryByText(/This leave is already issued on record HR-1/)).not.toBeInTheDocument()
  })

  it('clears prior saved actions when a new preview job is accepted and completes', async () => {
    const user = userEvent.setup()
    renderPage()

    await waitFor(() =>
      expect(
        screen
          .getAllByRole('button', { name: /^Preview$/ })
          .some((button) => !button.hasAttribute('disabled')),
      ).toBe(true),
    )
    const previewButton = screen
      .getAllByRole('button', { name: /^Preview$/ })
      .filter((button) => !button.hasAttribute('disabled'))
      .pop()
    expect(previewButton).toBeDefined()
    await user.click(previewButton!)
    await waitFor(() => expect(mockedApi.generateDocument).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(jobStatusState.handlers.has('job-1')).toBe(true))
    await act(async () => jobStatusState.handlers.get('job-1')?.(completedPreviewJob('job-1')))

    expect(await screen.findByText('Employee message before approval')).toBeVisible()
    expect(messageTemplatesApi.preview).toHaveBeenCalledWith({
      template_id: 'Demo',
      employee_id: 'G1',
      fields: mockedApi.generateDocument.mock.calls[0][0].fields,
      revise_of_book_id: null,
    })

    await user.click(await screen.findByRole('button', { name: /^Save to Records$/ }))
    await waitFor(() => expect(mockedApi.generateDocument).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(jobStatusState.handlers.has('job-2')).toBe(true))
    expect(toast.loading).toHaveBeenCalledWith(en.application.toast.saving)
    await act(async () => jobStatusState.handlers.get('job-2')?.(completedSavedJob('job-2')))

    expect(await screen.findByTestId('saved-actions')).toHaveTextContent('saved:42')
    expect(toast.success).toHaveBeenCalledWith(en.application.toast.saved, { id: 'loading-toast', reference: 'REF-42' })
    expect(await screen.findByRole('button', { name: /^Add to email$/ })).toBeVisible()

    await user.click(screen.getByRole('button', { name: /^Edit fields$/ }))
    const nextPreview = screen
      .getAllByRole('button', { name: /^Preview$/ })
      .filter((button) => !button.hasAttribute('disabled'))
      .pop()
    expect(nextPreview).toBeDefined()
    await user.click(nextPreview!)
    await waitFor(() => expect(mockedApi.generateDocument).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(jobStatusState.handlers.has('job-3')).toBe(true))
    await act(async () => jobStatusState.handlers.get('job-3')?.(completedPreviewJob('job-3')))

    expect(await screen.findByText('Ready to save to Records')).toBeVisible()
    expect(screen.queryByTestId('saved-actions')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Add to email$/ })).not.toBeInTheDocument()
  })

  it.each(['ledger.send', 'ledger.view'])('hides Add to email after a save without %s', async (missing) => {
    capState.denied.add(missing)
    const user = userEvent.setup()
    renderPage()
    await user.type(await screen.findByRole('textbox', { name: 'Notes' }), missing)
    await startPendingSave(user)
    await act(async () => jobStatusState.handlers.get('job-2')?.(completedSavedJob('job-2')))
    expect(await screen.findByTestId('saved-actions')).toHaveTextContent('saved:42')
    expect(screen.queryByRole('button', { name: /^Add to email$/ })).not.toBeInTheDocument()
  })

  it('replaces the save loading toast on a failed job without clearing the draft', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(await screen.findByRole('textbox', { name: 'Notes' }), 'Gate')
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Preview$/ })
      .some((button) => !button.hasAttribute('disabled'))).toBe(true))
    const preview = screen.getAllByRole('button', { name: /^Preview$/ })
      .filter((button) => !button.hasAttribute('disabled')).pop()!
    await user.click(preview)
    await waitFor(() => expect(jobStatusState.handlers.has('job-1')).toBe(true))
    await act(async () => jobStatusState.handlers.get('job-1')?.(completedPreviewJob('job-1')))
    expect(toast.loading).not.toHaveBeenCalled()
    await user.click(await screen.findByRole('button', { name: /^Save to Records$/ }))
    await waitFor(() => expect(jobStatusState.failures.has('job-2')).toBe(true))
    expect(toast.loading).toHaveBeenCalledWith(en.application.toast.saving)
    await act(async () => jobStatusState.failures.get('job-2')?.({
      job_id: 'job-2', status: 'failed', error_code: 'GENERATION_ERROR', error_message: 'boom',
    }))
    expect(toast.error).toHaveBeenCalledWith(en.application.toast.generateFailed, { id: 'loading-toast', description: 'boom' })
    expect(toast.success).not.toHaveBeenCalled()
    expect(clearDraft).not.toHaveBeenCalled()
    expect(settleDraftJob).toHaveBeenCalledWith('Demo', 'job-2', false)
    expect(screen.queryByTestId('saved-actions')).not.toBeInTheDocument()
  })

  it('retains the pending save through an interruption and settles without regenerating', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(await screen.findByRole('textbox', { name: 'Notes' }), 'Gate')
    await startPendingSave(user)

    await act(async () => jobStatusState.stopped.get('job-2')?.())
    expect(screen.queryByRole('button', { name: 'Stop waiting for preview' })).toBeNull()

    expect(toast.warning).toHaveBeenCalledWith(en.application.jobStatus.unknown, { id: 'loading-toast' })
    expect(screen.getByRole('button', { name: 'Fields' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'New form' })).toBeNull()
    await act(async () => jobStatusState.handlers.get('job-2')?.(completedSavedJob('job-2')))
    expect(await screen.findByTestId('saved-actions')).toHaveTextContent('saved:42')
    expect(mockedApi.generateDocument).toHaveBeenCalledTimes(2)
    expect(clearDraft).toHaveBeenCalledWith('Demo', 'written')
  })

  it('dismisses the pending save toast on unmount', async () => {
    const user = userEvent.setup()
    const view = renderPage()
    await startPendingSave(user)

    view.unmount()

    expect(toast.dismiss).toHaveBeenCalledExactlyOnceWith('loading-toast')
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})

describe('ApplicationPage New book from the Ledger Books desk', () => {
  const fromFolder = { booksLedgerReturn: { box: 'inbox', folder: 3 } }

  function HistoryProbe(): React.JSX.Element {
    const location = useLocation()
    const navigate = useNavigate()
    return (
      <>
        <output aria-label="location">{location.pathname}{location.search}</output>
        <output aria-label="router state">{JSON.stringify(location.state)}</output>
        <button type="button" onClick={() => navigate(-1)}>browser back</button>
      </>
    )
  }

  /** The desk entry sits under the service form, as after pressing New book. */
  function openService(templateId: string, state?: unknown): void {
    const slug = { 'General Book': 'general_book', Report: 'report' }[templateId] ?? 'acknowledgment_form'
    mockedApi.listTemplates.mockResolvedValue({
      items: [{ id: templateId, name_en: templateId, name_ar: templateId, category: 'admin' }],
    } as never)
    mockedApi.getTemplateFields.mockResolvedValue({
      meta: {},
      fields: templateId === 'General Book' ? [{ id: 'body', type: 'arabic_rich_full' }] : [],
      attachment_slots: [],
    } as never)
    mockedApi.createWordBook.mockResolvedValue({ book_id: 99 } as never)
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter
          initialEntries={['/ledger?folder=3&tab=books', { pathname: `/services/${slug}`, state }]}
          initialIndex={1}
        >
          <Routes>
            <Route path="/services/:slug?" element={<ApplicationPage />} />
            <Route path="*" element={null} />
          </Routes>
          <HistoryProbe />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  }

  async function reserve(user: UserEvent): Promise<void> {
    await user.type(await screen.findByRole('textbox', { name: 'Subject' }), 'Package subject')
    await user.click(screen.getByRole('button', { name: 'Set classification' }))
    await user.click(screen.getByRole('button', { name: en.application.startWord }))
    await waitFor(() => expect(screen.getByLabelText('location')).toHaveTextContent('/books/99/word'))
  }

  it.each(['General Book', 'Report'])('carries the saved compose draft into its own %s session', async (service) => {
    const state = { booksLedgerReturn: { accountId: 8, draftId: 29, revision: 5 } }
    openService(service, state)
    await reserve(userEvent.setup())
    expect(JSON.parse(screen.getByLabelText('router state').textContent ?? '')).toEqual(state)
  })

  it('hands the desk place to the Word session and leaves no form behind it', async () => {
    const user = userEvent.setup()
    openService('General Book', fromFolder)
    await reserve(user)
    expect(JSON.parse(screen.getByLabelText('router state').textContent ?? '')).toEqual(fromFolder)
    await user.click(screen.getByRole('button', { name: 'browser back' }))
    expect(screen.getByLabelText('location')).toHaveTextContent('/ledger?folder=3&tab=books')
  })

  it('cancels back to the desk place from the form', async () => {
    const user = userEvent.setup()
    openService('General Book', fromFolder)
    await user.click(await screen.findByRole('button', { name: en.ledger.booksDesk.backToList }))
    expect(screen.getByLabelText('location')).toHaveTextContent(/^\/ledger\?tab=books&folder=3$/)
    expect(mockedApi.createWordBook).not.toHaveBeenCalled()
  })

  it('cancels onto the desk entry already in history instead of adding a second one', async () => {
    const user = userEvent.setup()
    window.history.replaceState({ idx: 1 }, '')
    try {
      openService('General Book', fromFolder)
      await user.click(await screen.findByRole('button', { name: en.ledger.booksDesk.backToList }))
      expect(screen.getByLabelText('location')).toHaveTextContent(/^\/ledger\?folder=3&tab=books$/)
    } finally {
      window.history.replaceState(null, '')
    }
  })

  it('opens a standalone General Book with no return', async () => {
    const user = userEvent.setup()
    openService('General Book')
    expect(await screen.findByRole('button', { name: en.application.servicesTitle })).toBeVisible()
    expect(screen.queryByRole('button', { name: en.ledger.booksDesk.backToList })).not.toBeInTheDocument()
    await reserve(user)
    expect(screen.getByLabelText('router state')).toHaveTextContent('null')
    await user.click(screen.getByRole('button', { name: 'browser back' }))
    expect(screen.getByLabelText('location')).toHaveTextContent('/services/general_book')
  })

  it('never carries the desk place into another service', async () => {
    openService('Acknowledgment Form', fromFolder)
    expect(await screen.findByRole('button', { name: en.application.servicesTitle })).toBeVisible()
    expect(screen.queryByRole('button', { name: en.ledger.booksDesk.backToList })).not.toBeInTheDocument()
  })
})
