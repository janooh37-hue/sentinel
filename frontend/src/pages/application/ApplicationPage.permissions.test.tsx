import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const capabilityState = vi.hoisted(() => ({ allowed: new Set<string>(), mobile: false }))

vi.mock('@/lib/api', () => ({
  api: {
    listTemplates: vi.fn(),
    getSettings: vi.fn(),
    getTemplateFields: vi.fn(),
    generateDocument: vi.fn(),
    listBookClassifications: vi.fn(),
    createWordBook: vi.fn(),
    getBook: vi.fn(),
    getBookVersionFields: vi.fn(),
    getSavedSignature: vi.fn(),
  },
  ApiError: class ApiError extends Error {},
  apiErrorMessage: (error: unknown) => String(error),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: capabilityState.allowed,
    isLoading: false,
    has: (capability: string) => capabilityState.allowed.has(capability),
  }),
}))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => capabilityState.mobile }))
vi.mock('@/lib/clipboard', () => ({ copyToClipboard: vi.fn() }))
vi.mock('@/lib/applicationFormSchema', () => ({ buildZodSchema: () => z.object({}).passthrough() }))
vi.mock('@/components/application/TemplateForm', () => ({
  TemplateForm: ({ isClassificationAllowed, schema, onClassificationChange, form }: {
    isClassificationAllowed?: (code: string) => boolean
    schema: { fields: { id: string }[] }
    onClassificationChange: (code: string) => void
    form: UseFormReturn
  }) => (
    <FormProvider {...form}>
      {['7/1', '11/1', '1/1'].filter((code) => !isClassificationAllowed || isClassificationAllowed(code)).map((code) => <span key={code}>{code}</span>)}
      <button type="button" onClick={() => onClassificationChange('7/1')}>Choose classification</button>
      <TestFormValues />
      {schema.fields.map((field) => <span key={field.id}>{field.id}</span>)}
    </FormProvider>
  ),
}))
vi.mock('@/components/application/AttachmentsBlock', () => ({ AttachmentsBlock: () => null }))
vi.mock('@/components/books/ConfidentialitySelect', () => ({ ConfidentialitySelect: () => null }))
vi.mock('./EmployeeHeader', () => ({ EmployeeHeader: () => null }))
// A generated job finishes at once: the Preview tab then offers Save.
vi.mock('./JobStatus', async () => {
  // The mock factory is hoisted before static imports, so React must load inside it.
  const { useEffect } = await import('react')
  return {
    JobStatus: ({ jobId, onDone }: { jobId: string; onDone: (job: unknown) => void }) => {
      useEffect(() => onDone({ job_id: jobId, status: 'done', book_id: null, documents: [{ role: 'primary', document_id: 7 }] }), [jobId, onDone])
      return null
    },
  }
})
vi.mock('@/lib/formDrafts', () => ({
  clearAllDrafts: vi.fn(),
  clearDraft: vi.fn(),
  loadDraft: vi.fn(() => null),
  markDraft: vi.fn(),
  markDraftSent: vi.fn(),
  saveDraft: vi.fn(),
  settleDraftJob: vi.fn(),
  unmarkDraft: vi.fn(),
}))
vi.mock('@/lib/useKeyboardShortcuts', () => ({ useShortcutAction: vi.fn() }))
vi.mock('@/hooks/useEmailBasket', () => ({ useEmailBasket: () => ({ baskets: [] }) }))
vi.mock('@/components/books/SavedRecordActions', () => ({ SavedRecordActions: () => null }))
vi.mock('./notifyToggle', () => ({ shouldShowNotifyToggle: () => false }))
vi.mock('./ApprovedViolationUpload', () => ({ ApprovedViolationUpload: () => null }))

import { api } from '@/lib/api'
import { FormProvider, useFormContext, type UseFormReturn } from 'react-hook-form'
import { ApplicationPage } from './ApplicationPage'
import type { SessionUser } from '@/lib/api'
import { AuthContext, type AuthContextValue } from '@/lib/authContext'
import { copyToClipboard } from '@/lib/clipboard'
import i18n from '@/lib/i18n'
import { toast } from '@/lib/toast'
import ar from '@/locales/ar.json'


function TestFormValues() {
  const { setValue } = useFormContext()
  return <button type="button" onClick={() => {
    setValue('subject', 'Fleet letter')
    setValue('recipient_id', 42)
    setValue('cc', ['Operations'])
    setValue('hand_sign_manager', true)
    setValue('hand_sign_employee', true)
  }}>Choose recipient</button>
}
const templates = {
  items: [
    {
      id: 'General Book',
      name_en: 'General Book',
      name_ar: 'الكتاب العام',
      form_number: '1',
      category: 'admin' as const,
      signing_path: 'auto' as const,
      has_code: false,
      notifies_employee: false,
      feature_minted: false,
    },
    {
      id: 'Demo companion',
      name_en: 'Demo companion',
      name_ar: 'نموذج مساعد',
      form_number: '2',
      category: 'admin' as const,
      signing_path: 'auto' as const,
      has_code: false,
      notifies_employee: false,
      feature_minted: false,
    },
  ],
}

function renderPage(entry = '/services', scopedRole: 'inmate_reporter' | 'fleet_reporter' | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const user = { id: 7, employee_id: 'G7', role: scopedRole ?? 'operator', scoped_role: scopedRole } as SessionUser
  const auth: AuthContextValue = {
    user, status: 'authed', login: async () => user, logout: async () => undefined,
    refetch: async () => undefined, setUser: () => undefined,
  }
  return render(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={auth}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/services/:slug?" element={<ApplicationPage />} />
          <Route path="/books/5" element={<div>Record 5</div>} />
          <Route path="/friday-duty" element={<div>Friday roster destination</div>} />
        </Routes>
      </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  )
}

describe('ApplicationPage service permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capabilityState.allowed = new Set()
    capabilityState.mobile = false
    vi.mocked(api.listTemplates).mockResolvedValue(templates)
    vi.mocked(api.getSettings).mockResolvedValue({} as never)
    vi.mocked(api.listBookClassifications).mockResolvedValue({ items: [] })
    vi.mocked(api.getTemplateFields).mockResolvedValue({
      meta: templates.items[0], needs_manager: true, needs_submitter: false,
      fields: [
        { id: 'subject', type: 'text', label_en: 'Subject', label_ar: 'الموضوع', required: true },
        { id: 'body', type: 'arabic_rich_full', label_en: 'Body', label_ar: 'نص الكتاب', required: true },
        { id: 'manager_id', type: 'manager_picker', label_en: 'Manager', label_ar: 'المدير', required: false },
        { id: 'recipient_id', type: 'recipient_picker', label_en: 'Recipient', label_ar: 'المستلم', required: false },
        { id: 'cc', type: 'recipient_multi_picker', label_en: 'CC', label_ar: 'نسخة إلى', required: false },
        { id: 'hand_sign_manager', type: 'hand_sign_checkbox', label_en: 'Manager signature', label_ar: 'توقيع المدير', required: false, default: 'true' },
        { id: 'hand_sign_employee', type: 'hand_sign_checkbox', label_en: 'Employee signature', label_ar: 'توقيع الموظف', required: false, default: 'true' },
      ],
    } as never)
  })

  it('shows service templates when all creation capabilities are granted', async () => {
    capabilityState.allowed = new Set([
      'documents.generate',
      'books.view',
      'books.service.General Book',
      'books.create',
      'books.edit',
      'books.service.Demo companion',
    ])
    renderPage()

    expect(await screen.findByText('Administration')).toBeVisible()
    expect(screen.getByText('General Book')).toBeVisible()
    expect(screen.getByText('Other')).toBeVisible()
    expect(screen.getByText('Demo companion')).toBeVisible()
  })

  it.each([true, false])('signs a Report as the author only when they edit just their own papers (%s)', async (ownOnly) => {
    capabilityState.allowed = new Set([
      'documents.generate', 'books.ledger', 'books.create', 'books.service.Report', ownOnly ? 'books.author' : 'books.edit',
    ])
    const report = { ...templates.items[0]!, id: 'Report', name_en: 'Report', name_ar: 'تقرير' }
    vi.mocked(api.listTemplates).mockResolvedValue({ items: [report] })
    vi.mocked(api.getSavedSignature).mockResolvedValue(null)
    vi.mocked(api.createWordBook).mockResolvedValue({ book_id: 9 } as never)
    vi.mocked(api.getTemplateFields).mockResolvedValue({
      meta: report, needs_manager: false, needs_submitter: false,
      fields: [
        { id: 'signer_id', type: 'employee_picker', label_en: 'Signer', label_ar: 'الموقّع', required: true },
        { id: 'subject', type: 'text', label_en: 'Subject', label_ar: 'الموضوع', required: true },
        { id: 'sign', type: 'checkbox', label_en: 'Sign now', label_ar: 'توقيع الآن', required: false, default: 'true' },
      ],
    } as never)
    renderPage('/services/report')

    expect(await screen.findByText('subject')).toBeVisible()
    if (!ownOnly) {
      expect(screen.getByText('signer_id')).toBeVisible()
      expect(screen.queryByText('G7')).not.toBeInTheDocument()
      return
    }
    expect(screen.queryByText('signer_id')).not.toBeInTheDocument()
    expect(screen.queryByText('sign')).not.toBeInTheDocument()
    expect(screen.getByText('G7')).toBeVisible()
    expect(await screen.findByRole('button', { name: 'Add your signature' })).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Reserve reference and continue' }))
    await waitFor(() => expect(api.createWordBook).toHaveBeenCalled())
    expect(vi.mocked(api.createWordBook).mock.calls[0]![0]).toMatchObject({ signer_employee_id: 'G7', sign: true })
  })

  it('hides a non-dashboard service whose capability is denied', async () => {
    capabilityState.allowed = new Set([
      'documents.generate',
      'books.view',
      'books.service.General Book',
      'books.create',
      'books.edit',
    ])
    renderPage('/services/demo_companion')
    expect(await screen.findByRole('heading', { level: 1, name: i18n.t('notFound.title') })).toBeVisible()
    cleanup()
    renderPage()

    expect(await screen.findByText('Administration')).toBeVisible()
    expect(screen.queryByText('Other')).not.toBeInTheDocument()
    expect(screen.queryByText('Demo companion')).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Demo companion' } })
    expect(await screen.findByText('No services match your search.')).toBeVisible()
    expect(screen.queryByText('Demo companion')).not.toBeInTheDocument()
  })

  it.each(['friday_duty.manage', 'friday_duty.view'] as const)(
    'opens Friday Duty from Leave & Attendance with only %s',
    async (capability) => {
      capabilityState.allowed = new Set([capability])
      renderPage('/services?group=leave')
      fireEvent.click(screen.getByRole('button', { name: 'Friday Duty' }))
      expect(await screen.findByText('Friday roster destination')).toBeVisible()
      expect(api.listTemplates).not.toHaveBeenCalled()
    },
  )

  it('hides synthetic tiles whose destination capability is missing', async () => {
    capabilityState.allowed = new Set(['documents.generate', 'books.view'])
    renderPage()

    expect(await screen.findByText('No services are available for this account.')).toBeVisible()
    for (const label of ['Training', 'Duty Locations & Transfers', 'Employee Absence', 'Friday Duty']) {
      expect(screen.queryByText(label)).not.toBeInTheDocument()
    }
  })

  it('shows temporary cover without opening the document workflow for a cover-only manager', async () => {
    capabilityState.allowed = new Set(['workforce.duty_cover.manage'])
    renderPage('/services?group=leave')

    expect(await screen.findByRole('button', { name: /Temporary duty cover/ })).toBeVisible()
    expect(api.listTemplates).not.toHaveBeenCalled()
  })

  it('keeps the cover service usable when document templates fail to load', async () => {
    capabilityState.allowed = new Set(['documents.generate', 'books.view', 'workforce.duty_cover.manage'])
    vi.mocked(api.listTemplates).mockRejectedValue(new Error('Template service unavailable'))
    renderPage('/services?group=leave')

    expect(await screen.findByRole('button', { name: /Temporary duty cover/ })).toBeVisible()
  })

  it('shows temporary cover and hides Duty Locations for a workforce viewer without duty transfers', async () => {
    capabilityState.allowed = new Set(['documents.generate', 'books.view', 'workforce.people.view'])
    renderPage('/services?group=leave')

    expect(await screen.findByRole('button', { name: /Temporary duty cover/ })).toBeVisible()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Duty Locations' } })
    expect(await screen.findByText('No services match your search.')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Duty Locations/ })).not.toBeInTheDocument()
  })

  it('hides Duty Locations when duty transfer is denied even with General Book access', async () => {
    capabilityState.allowed = new Set([
      'documents.generate',
      'books.view',
      'books.service.General Book',
      'books.create',
      'books.edit',
    ])
    renderPage()

    expect(await screen.findByText('Administration')).toBeVisible()
    expect(screen.queryByText('Employee Affairs')).not.toBeInTheDocument()
  })

  it('uses calibrated artwork for synthetic and supported template tiles', async () => {
    capabilityState.allowed = new Set([
      'documents.generate',
      'books.view',
      'books.service.General Book',
      'books.create',
      'books.edit',
      'documents.duty_transfer',
      'leaves.view',
      'leaves.create',
      'leaves.edit',
      'training.view',
      'friday_duty.manage',
    ])
    for (const [group, label, artwork] of [
      ['leave', 'Friday Duty', 'friday-duty'],
      ['leave', 'Training', 'national-service'],
      ['employee-affairs', 'Duty Locations & Transfers', 'duty-locations'],
      ['leave', 'Employee Absence', 'employee-absence'],
      ['administration', 'General Book', 'general-book'],
    ]) {
      renderPage(`/services?group=${group}`)
      const text = await screen.findByText(label)
      const tile = text.closest('button')
      expect(tile).not.toBeNull()
      expect(tile?.querySelector(`[data-service-artwork="${artwork}"]`)).toBeInTheDocument()
      cleanup()
    }
  })

  it.each([
    ['documents.generate', ['books.view', 'books.service.General Book']],
    ['books.view', ['documents.generate', 'books.service.General Book']],
    ['service access', ['documents.generate', 'books.view']],
  ])('does not show or deep-link a service missing %s', async (missing, allowed) => {
    capabilityState.allowed = new Set([...allowed, 'books.create', 'books.edit', 'training.view'])
    renderPage('/services/general_book')
    // Without the first two, `App.tsx` closes the route before this page.
    if (missing === 'service access') expect(await screen.findByRole('heading', { level: 1, name: i18n.t('notFound.title') })).toBeVisible()
    else await screen.findByRole('heading', { level: 1 })
    expect(screen.queryByText('subject')).not.toBeInTheDocument()
    cleanup()
    renderPage()

    expect(await screen.findByText('Leave & Attendance')).toBeVisible()
    expect(screen.queryByText('Administration')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Services/i })).not.toBeInTheDocument()
    expect(screen.queryByText('General Book')).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'word letter' } })
    expect(await screen.findByText('No services match your search.')).toBeVisible()
    expect(screen.queryByText('General Book')).not.toBeInTheDocument()
  })

  it.each([
    [['books.create', 'books.author'], '/services/general_book', true],
    // An administrator denied books.author, so the server does not list it.
    [['books.create'], '/services/general_book', false],
    [[], '/services/general_book', false],
    [['books.edit'], '/services/general_book', false],
    [['books.edit'], '/services/general_book?revise=5', true],
    [['books.edit', 'books.templates'], '/services/general_book', true],
  ] as const)('with %j opens %s: %s', async (extra, path, opens) => {
    capabilityState.allowed = new Set(['documents.generate', 'books.view', 'books.service.General Book', ...extra])
    renderPage(path)
    const closed = { level: 1, name: i18n.t('notFound.title') }
    if (opens) {
      await waitFor(() => expect(api.getTemplateFields).toHaveBeenCalled())
      expect(screen.queryByRole('heading', closed)).not.toBeInTheDocument()
    } else {
      expect(await screen.findByRole('heading', closed)).toBeVisible()
    }
  })

  it('shows the fleet reporter only the Report tile on desktop', () => {
    capabilityState.allowed = new Set(['documents.generate', 'books.view', 'books.service.General Book', 'books.service.Report', 'books.service.Vehicle Fines'])
    renderPage('/services', 'fleet_reporter')
    const report = screen.getByRole('button', { name: /^Report/ })
    expect(report).toBeEnabled()
    expect(screen.queryByText('General Book')).not.toBeInTheDocument()
  })

  it('explains the PC requirement when copy is unavailable on the phone', () => {
    capabilityState.mobile = true
    capabilityState.allowed = new Set(['documents.generate', 'books.view', 'books.service.Report'])
    renderPage('/services', 'fleet_reporter')
    expect(screen.getByRole('heading', { name: 'Report' })).toBeVisible()
    expect(screen.getByText(/open Services on a PC with Microsoft Word/)).toBeVisible()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('sends an old Report revision address to its record, not to a second Report', () => {
    capabilityState.allowed = new Set(['documents.generate', 'books.edit', 'books.service.Report'])
    renderPage('/services/report?revise=5')
    expect(screen.getByText('Record 5')).toBeVisible()
  })

  it('hands off only the authorized report URL on the phone, without query or fragment', async () => {
    capabilityState.mobile = true
    capabilityState.allowed = new Set(['documents.generate', 'books.view', 'books.service.Report', 'books.service.General Book'])
    const user = userEvent.setup()
    const success = vi.spyOn(toast, 'success').mockImplementation(() => 'copied')
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    try {
      renderPage('/services/report?revise=5#private', 'fleet_reporter')
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Copy report link' }))
      expect(copyToClipboard).toHaveBeenCalledWith(`${window.location.origin}/services/report`)
      await waitFor(() => expect(success).toHaveBeenCalledWith('Report link copied.'))
      expect(api.createWordBook).not.toHaveBeenCalled()
    } finally {
      success.mockRestore()
    }
  })

  it('reports clipboard failure in Arabic and leaves the desktop instructions visible', async () => {
    capabilityState.mobile = true
    capabilityState.allowed = new Set(['documents.generate', 'books.view', 'books.service.Report'])
    const user = userEvent.setup()
    const failure = vi.spyOn(toast, 'error').mockImplementation(() => 'failed')
    vi.mocked(copyToClipboard).mockResolvedValue(false)
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage('ar')
    try {
      renderPage('/services', 'fleet_reporter')
      await user.click(screen.getByRole('button', { name: ar.application.fleetReporter.copyReportLink }))
      await waitFor(() => expect(failure).toHaveBeenCalledWith(ar.common.copyFailed))
      expect(screen.getByText(ar.application.fleetReporter.desktopHandoff)).toBeVisible()
    } finally {
      failure.mockRestore()
      cleanup()
      await i18n.changeLanguage('en')
    }
  })

  it('does not offer a report handoff when report creation is denied', () => {
    capabilityState.mobile = true
    capabilityState.allowed = new Set(['documents.generate', 'books.view', 'books.service.General Book'])
    userEvent.setup()
    renderPage('/services/report', 'fleet_reporter')
    expect(screen.queryByRole('heading', { name: 'Report' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Copy report link' })).not.toBeInTheDocument()
  })

  it.each([false, true])('keeps the inmate violations and Report tiles unchanged (mobile=%s)', (mobile) => {
    capabilityState.mobile = mobile
    renderPage('/services', 'inmate_reporter')
    const tiles = screen.getAllByRole('button')
    expect(tiles).toHaveLength(2)
    expect(tiles[0]).toHaveTextContent('Inmate Conduct Violations')
    expect(tiles[1]).toHaveTextContent('Report')
    expect(tiles[1]).toHaveProperty('disabled', mobile)
    expect(screen.queryByText('General Book')).not.toBeInTheDocument()
  })

  it('does not open a new General Book for a fleet reporter', async () => {
    capabilityState.allowed = new Set(['documents.generate', 'books.view', 'books.service.General Book', 'books.service.Report', 'books.category.11/1'])
    renderPage('/services/general_book', 'fleet_reporter')
    expect(await screen.findByRole('button', { name: /Report/ })).toBeVisible()
    expect(screen.queryByText('subject')).not.toBeInTheDocument()
    expect(api.getTemplateFields).not.toHaveBeenCalled()
  })

  it('revises a fleet reporter\'s General Book without manager controls, keeping its recipient', async () => {
    capabilityState.allowed = new Set(['documents.generate', 'books.view', 'books.service.General Book', 'books.category.11/1'])
    vi.mocked(api.getBook).mockResolvedValue({
      id: 5, ref_number: '1/11/1/GSSG/5', classification_code: '11/1', approval_state: 'returned',
      versions: [{ id: 9, version_no: 1, template_id: 'General Book' }],
    } as never)
    vi.mocked(api.getBookVersionFields).mockResolvedValue({ fields: { subject: 'Maintenance', recipient_id: 42 } } as never)
    vi.mocked(api.generateDocument)
      .mockResolvedValueOnce({ job_id: 'preview' } as never)
      // Keep the save pending: this test asserts the outgoing request, not the saved record.
      .mockImplementationOnce(() => new Promise(() => {}))
    renderPage('/services/general_book?revise=5', 'fleet_reporter')
    expect(await screen.findByText('recipient_id')).toBeVisible()
    for (const picker of ['manager_id', 'hand_sign_manager']) expect(screen.queryByText(picker)).not.toBeInTheDocument()

    // The real form has no body-mode toggle: the revision previews, then saves.
    const previewButton = screen.getAllByRole('button', { name: /Preview/i })
      .find((button) => button.getAttribute('type') === 'submit')
    expect(previewButton).toBeDefined()
    fireEvent.click(previewButton!)
    await vi.waitFor(() => expect(api.generateDocument).toHaveBeenCalledTimes(1))
    const preview = vi.mocked(api.generateDocument).mock.calls[0][0]
    expect(preview).toMatchObject({ commit: false, revise_of_book_id: 5, classification_code: '11/1' })
    expect(preview.embed_signature).not.toHaveProperty('manager')
    expect(preview.fields).toMatchObject({ recipient_id: 42 })

    fireEvent.click(await screen.findByRole('button', { name: /Save to Records/i }))
    await vi.waitFor(() => expect(api.generateDocument).toHaveBeenCalledTimes(2))
    const save = vi.mocked(api.generateDocument).mock.calls[1][0]
    expect(save).toMatchObject({ commit: true, revise_of_book_id: 5, classification_code: '11/1' })
    expect(api.createWordBook).not.toHaveBeenCalled()
  })
})
