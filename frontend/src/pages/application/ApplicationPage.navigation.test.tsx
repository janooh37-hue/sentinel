import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import type * as ApiModule from '@/lib/api'
import type * as AuthContextModule from '@/lib/authContext'
import { NavBellPopover } from '@/components/shell/NavBellPopover'
import { api } from '@/lib/api'
import i18n from '@/lib/i18n'
import { messageTemplatesApi } from '@/lib/messageTemplates'
import { ApplicationPage } from './ApplicationPage'
import { inmateRegisterHref } from './statistics/registerModel'
import { workflowMonth } from './statistics/workflowFixtures'

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listTemplates: vi.fn(),
      getSettings: vi.fn(),
      getTemplateFields: vi.fn(),
      getInmateRegisterMonth: vi.fn(),
      getInmateRegisterAwaitingClose: vi.fn(),
      getDecisionNotices: vi.fn().mockResolvedValue({ items: [], total: 0 }),
      getInboxSummary: vi.fn().mockResolvedValue({ unread: 0 }),
      getInmateRegisterCandidates: vi.fn(),
      listInmateNationalities: vi.fn(),
      getApprovalSummary: vi.fn().mockResolvedValue({
        can_view_sent: false,
        available_received_kinds: [],
        signature: { count: 0, oldest: null },
        review: { count: 0, oldest: null },
        sent: { count: 0, oldest: null },
        returned_count: 0,
        actionable_count: 0,
      }),
    },
  }
})
vi.mock('@/lib/authContext', async (importOriginal) => ({
  ...(await importOriginal<typeof AuthContextModule>()),
  useAuth: () => ({ user: { id: 1 }, status: 'authed' }),
}))
const templateEditor = vi.hoisted(() => ({ allowed: true }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({
  isLoading: false,
  has: (capability: string) => capability === 'books.view' || capability === 'documents.generate' ||
    capability.startsWith('books.service.') || capability === 'books.servicerecords.Inmate Conduct Violations' ||
    (capability === 'messages.templates' && templateEditor.allowed),
}) }))
vi.mock('@/lib/useIdentity', () => ({ useIdentity: () => ({ isAdmin: false }) }))
vi.mock('@/pages/leaves/useAwaitingReturnCount', () => ({ useAwaitingReturnCount: () => ({ data: { count: 0 } }) }))
vi.mock('@/pages/ledger/outlook/useFlagCount', () => ({ useFlagCount: () => ({ data: { count: 0 } }) }))
vi.mock('@/pages/scanBack/useScanBack', () => ({ useScanBack: () => ({ count: 0 }) }))
vi.mock('@/pages/scanInbox/useScanInboxCount', () => ({ useScanInboxCount: () => ({ data: { total: 0 } }) }))
vi.mock('@/lib/applicationFormSchema', () => ({ buildZodSchema: () => z.object({}) }))
vi.mock('@/components/application/TemplateForm', () => ({ TemplateForm: () => <div data-testid="template-form" /> }))
vi.mock('@/components/application/AttachmentsBlock', () => ({ AttachmentsBlock: () => null }))
vi.mock('./EmployeeHeader', () => ({ EmployeeHeader: () => null }))
vi.mock('./JobStatus', () => ({ JobStatus: () => null }))
vi.mock('@/lib/formDrafts', () => ({ clearAllDrafts: vi.fn(), clearDraft: vi.fn(), loadDraft: vi.fn(() => null), saveDraft: vi.fn() }))
vi.mock('@/lib/useKeyboardShortcuts', () => ({ useShortcutAction: vi.fn() }))
vi.mock('@/hooks/useEmailBasket', () => ({ useEmailBasket: () => ({ baskets: [] }) }))
vi.mock('@/components/books/SavedRecordActions', () => ({ SavedRecordActions: () => null }))
vi.mock('./notifyToggle', () => ({ shouldShowNotifyToggle: () => false }))
vi.mock('./ApprovedViolationUpload', () => ({ ApprovedViolationUpload: () => <div data-testid="approved-upload" /> }))
vi.mock('@/components/templates/ServiceNotificationTab', () => ({
  ServiceNotificationTab: ({ service }: { service: string }) =>
    <div data-testid="notification-templates" data-service={service} />,
}))
vi.mock('@/components/templates/ServiceDraftTab', () => ({
  ServiceDraftTab: ({ service }: { service: string }) => <div data-testid="draft-templates" data-service={service} />,
}))
vi.mock('@/lib/draftTemplates', () => ({
  useDraftVariants: () => [{ key: 'Demo', services: ['Demo'] }],
  draftKeysForService: (variants: { key: string; services: string[] }[], service: string) =>
    variants.filter((variant) => variant.services.includes(service)).map((variant) => variant.key),
}))

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  return (
    <>
      <output data-testid="location">{location.pathname}{location.search}</output>
      <button type="button" onClick={() => navigate(-1)}>browser back</button>
    </>
  )
}

function renderServices(entry: string): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <NavBellPopover />
        <Routes>
          <Route path="/services/:slug?" element={<ApplicationPage />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  templateEditor.allowed = true
  void i18n.changeLanguage('en')
  vi.spyOn(messageTemplatesApi, 'list').mockResolvedValue([])
  vi.mocked(api.listTemplates).mockResolvedValue({ items: ['Inmate Conduct Violations', 'Demo'].map((id) => ({
    id, name_en: id, name_ar: id, category: 'admin', notifies_employee: false,
  })) } as never)
  vi.mocked(api.getSettings).mockResolvedValue({ sms_autosend_enabled: false } as never)
  vi.mocked(api.getTemplateFields).mockResolvedValue({ meta: {}, needs_manager: false, needs_submitter: false, fields: [], attachment_slots: [] } as never)
  vi.mocked(api.getInmateRegisterMonth).mockResolvedValue(workflowMonth())
  vi.mocked(api.getInmateRegisterAwaitingClose).mockResolvedValue({
    months: [{ year: 2026, month: 8, row_count: 0, pending_count: 0, closable: true, stage: 'prepare', assigned: false }],
    count: 1,
  })
  vi.mocked(api.getInmateRegisterCandidates).mockResolvedValue([])
  vi.mocked(api.listInmateNationalities).mockResolvedValue({ items: [], aliases: {} })
})

describe('ApplicationPage same-path monthly navigation', () => {
  it('rehydrates statistics when the bell navigates from another form', async () => {
    const user = userEvent.setup()
    renderServices('/services/demo')

    expect(await screen.findByTestId('template-form')).toBeVisible()
    await user.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }))
    await user.click(screen.getByRole('button', { name: /August 2026/ }))

    await waitFor(() => expect(api.getInmateRegisterMonth).toHaveBeenCalledWith({ year: 2026, month: 8 }))
    expect(screen.getByRole('button', { name: i18n.t('application.approvedViolation.monthlyStatistics') })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: i18n.t('inmateStats.views.register') })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('template-form')).not.toBeVisible()
    expect(screen.getByTestId('location')).toHaveTextContent(inmateRegisterHref(2026, 8))
  })
})

describe('ApplicationPage service URLs', () => {
  it('keeps statistics mode when the register month changes', async () => {
    const user = userEvent.setup()
    renderServices(inmateRegisterHref(2026, 8))
    await user.click(await screen.findByRole('button', { name: i18n.t('inmateStats.month.previous') }))
    expect(screen.getByTestId('location')).toHaveTextContent(inmateRegisterHref(2026, 7))
    expect(api.getInmateRegisterMonth).toHaveBeenCalledWith({ year: 2026, month: 7 })
  })

  it('shows notification and email editors from the message service catalog', async () => {
    vi.mocked(messageTemplatesApi.list).mockResolvedValue([{
      event: 'demo', label: { en: 'Demo', ar: 'نموذج' }, group: 'forms', services: ['Demo'],
      timing: 'on_save', default: { en: 'Hello', ar: 'مرحباً' }, override: null, variables: [],
      default_enabled: true, default_mode: 'prefill',
    }])
    const user = userEvent.setup()
    renderServices('/services/demo?tab=notification')

    expect(await screen.findByTestId('notification-templates')).toHaveAttribute('data-service', 'Demo')
    expect(screen.getByRole('button', { name: 'Notification' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'Email draft' }))
    expect(screen.getByTestId('draft-templates')).toHaveAttribute('data-service', 'Demo')
    expect(screen.getByTestId('location')).toHaveTextContent('/services/demo?tab=email-draft')
  })

  it('uses employee-notification metadata for the Violation Form fallback', async () => {
    vi.mocked(api.listTemplates).mockResolvedValue({ items: [{
      id: 'Violation Form', name_en: 'Violation Form', name_ar: 'المخالفة',
      category: 'admin', notifies_employee: true,
    }] } as never)
    renderServices('/services/violation?tab=notification')

    expect(await screen.findByTestId('notification-templates')).toHaveAttribute('data-service', 'Violation Form')
    expect(screen.queryByRole('button', { name: 'Email draft' })).not.toBeInTheDocument()
  })

  it('has no template tabs without messages.templates, even from the URL', async () => {
    templateEditor.allowed = false
    vi.mocked(messageTemplatesApi.list).mockResolvedValue([{
      event: 'demo', label: { en: 'Demo', ar: 'نموذج' }, group: 'forms', services: ['Demo'],
      timing: 'on_save', default: { en: 'Hello', ar: 'مرحباً' }, override: null, variables: [],
      default_enabled: true, default_mode: 'prefill',
    }])
    renderServices('/services/demo?tab=notification')

    expect(await screen.findByTestId('template-form')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Notification' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Email draft' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('notification-templates')).not.toBeInTheDocument()
  })

  it('returns to the filtered catalog on Back after picking a service', async () => {
    const user = userEvent.setup()
    renderServices('/services?q=dem')
    await user.click(await screen.findByRole('button', { name: /Demo/ }))
    expect(await screen.findByTestId('template-form')).toBeVisible()
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/services\/demo$/)

    await user.click(screen.getByRole('button', { name: 'browser back' }))

    expect(await screen.findByRole('searchbox', { name: i18n.t('application.searchServices') })).toHaveValue('dem')
    expect(screen.queryByTestId('template-form')).not.toBeInTheDocument()
  })
})
