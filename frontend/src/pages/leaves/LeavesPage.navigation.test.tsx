import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type * as ApiModule from '@/lib/api'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError, type LeaveListItem } from '@/lib/api'
import i18n from '@/lib/i18n'
import { todayIso } from '@/lib/leaveDateMath'
import { LeavesPage } from './LeavesPage'

const item: LeaveListItem = {
  id: 7, employee_id: 'G7', employee_name_en: 'Test Employee', leave_type: 'Annual Leave',
  start_date: '2026-09-01', end_date: '2026-09-02', status: 'Pending', days: 2,
  created_at: '2026-08-31T12:00:00', has_certificate: false,
}
const detail: ApiModule.LeaveRead = { ...item, request_date: null, doc_path: null, certificate_path: null }

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listLeaves: vi.fn(),
      listTemplates: vi.fn().mockResolvedValue({ items: [] }),
      getLeave: vi.fn(),
      updateLeave: vi.fn(),
      getLeaveBalance: vi.fn().mockResolvedValue({}),
    },
  }
})

const caps = vi.hoisted((): { has: (capability: string) => boolean } => ({ has: () => true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: new Set(['leaves.create', 'leaves.view']), isLoading: false, has: (capability: string) => caps.has(capability) }),
}))
vi.mock('@/components/ledger/PdfViewer', () => ({
  default: ({ base64Url }: { base64Url: string }) => <output>{base64Url}</output>,
}))
vi.mock('@/components/notify/SendButton', () => ({ SendButton: () => null }))
vi.mock('@/components/notify/NotifyEmployeeToggle', () => ({ NotifyEmployeeToggle: () => null }))
vi.mock('./NationalServiceDialog', () => ({
  NationalServiceDialog: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? <div role="dialog" aria-label="National Service"><button onClick={onClose}>Close service</button></div> : null,
}))
vi.mock('@/components/templates/ServiceNotificationTab', () => ({
  ServiceNotificationTab: ({ service }: { service: string }) =>
    <div data-testid="notification-templates" data-service={service} />,
}))
vi.mock('@/components/templates/ServiceDraftTab', () => ({
  ServiceDraftTab: ({ service }: { service: string }) => <div data-testid="draft-templates" data-service={service} />,
}))

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  return <><output data-testid="location">{location.pathname}{location.search}</output><button onClick={() => navigate(-1)}>Back</button></>
}

function mockViewport() {
  const media = new EventTarget()
  let compact = true
  const original = window.matchMedia
  vi.spyOn(window, 'matchMedia').mockImplementation((query) =>
    query === '(width < 48rem)'
      ? {
          ...original(query),
          get matches() { return compact },
          addEventListener: media.addEventListener.bind(media),
          removeEventListener: media.removeEventListener.bind(media),
        }
      : original(query),
  )
  return (width: number, browserFont = 16): void => {
    const next = width < 48 * browserFont
    if (compact === next) return
    compact = next
    act(() => { media.dispatchEvent(new Event('change')) })
  }
}

function createClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
}

function renderLeaves(initialEntry: string, client = createClient()): QueryClient {
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe />
        <Routes><Route path="/leaves" element={<LeavesPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}

function deferred<T>() {
  // The project's ES2023 lib does not yet expose Promise.withResolvers.
  let resolve!: (value: T) => void
  const response = new Promise<T>((done) => { resolve = done })
  return { response, resolve }
}

let resize: (width: number, browserFont?: number) => void
beforeEach(() => {
  vi.clearAllMocks()
  caps.has = () => true
  resize = mockViewport()
  // The virtualizer reads the viewport's client height and each card's offset height.
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150)
  vi.mocked(api.listLeaves).mockReset().mockResolvedValue({ items: [], total: 0, offset: 0, limit: 50 })
  vi.mocked(api.getLeave).mockReset().mockResolvedValue(detail)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe.each([390, 1440])('leave papers at %ipx', (width) => {
  const papers = [
    { id: 51, template_id: 'Leave Application Form', created_at: item.created_at },
    { id: 72, template_id: 'Duty Resumption Form', created_at: '2026-09-03T12:00:00' },
  ]
  const trigger = /Test Employee.*Annual Leave/i
  beforeEach(() => {
    resize(width)
    vi.mocked(api.listLeaves).mockResolvedValue({ items: [item], total: 1, limit: 50, offset: 0 })
    vi.mocked(api.getLeave).mockResolvedValue({ ...detail, linked_documents: papers })
  })

  it('opens details and the newest paper together, without a separate preview dialog', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    renderLeaves('/leaves')
    fireEvent.click(await screen.findByRole('button', { name: trigger }))
    expect(await screen.findByText(`${api.documentDownloadUrl(72, 'pdf')}&encoding=base64`)).toBeVisible()
    const region = screen.getByRole('region', { name: i18n.t('viewer.title') })
    const preview = within(region)
    expect(region).toHaveTextContent(i18n.t('leaves.report.paperFallback'))
    expect(screen.queryByRole('dialog', { name: i18n.t('viewer.title') })).toBeNull()
    expect(screen.getByTestId('location').textContent).toBe('/leaves?open=7')
    const notes = screen.getByRole('textbox', { name: i18n.t('leaves.report.notes') })
    fireEvent.change(notes, { target: { value: 'Pending cover' } })
    fireEvent.click(preview.getByRole('button', { name: i18n.t('common.next') }))
    expect(await preview.findByText(`${api.documentDownloadUrl(51, 'pdf')}&encoding=base64`)).toBeVisible()
    fireEvent.click(preview.getByRole('button', { name: i18n.t('viewer.openNewTab') }))
    expect(open).toHaveBeenCalledWith(api.documentDownloadUrl(51, 'pdf'), '_blank', 'noopener')
    fireEvent.keyDown(notes, { key: 'ArrowLeft' })
    expect(preview.getByRole('link')).toHaveAttribute('href', api.documentDownloadUrl(51, 'pdf'))
    fireEvent.click(preview.getByRole('button', { name: i18n.t('common.previous') }))
    expect(preview.getByRole('link')).toHaveAttribute('href', api.documentDownloadUrl(72, 'pdf'))
    expect(notes).toHaveValue('Pending cover')
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/leaves'))
  })

  it('opens the authorized PDF certificate when there is no generated form', async () => {
    vi.mocked(api.getLeave).mockResolvedValue({
      ...detail, leave_type: 'National Service', certificate_path: 'leave_certificates/7/proof.PDF',
      linked_documents: [],
    })
    renderLeaves('/leaves?open=7&papers=1')
    expect(await screen.findByText('/api/v1/leaves/7/certificate?encoding=base64')).toBeVisible()
    expect(screen.getByRole('region', { name: i18n.t('viewer.title') })).not.toHaveTextContent('leave_certificates/')
  })

  it.each(['Escape', 'Back'])('returns focus to the leave after %s', async (dismiss) => {
    renderLeaves('/leaves')
    const button = await screen.findByRole('button', { name: trigger })
    button.focus()
    fireEvent.click(button)
    const next = await screen.findByRole('button', { name: i18n.t('common.next') })
    next.focus()
    expect(next).toHaveFocus()
    if (dismiss === 'Escape') fireEvent.keyDown(next, { key: 'Escape' })
    else fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: i18n.t('viewer.title') })).toBeNull())
    expect(button).toHaveFocus()
  })

  it.each([401, 403, 404, 410])('evicts previously visible leave data on %i', async (status) => {
    const client = createClient()
    client.setQueryData(['leave', item.id], { ...detail, linked_documents: papers, notes: 'Private' })
    vi.mocked(api.getLeave).mockRejectedValueOnce(new ApiError(status, 'LEAVE_DENIED', 'Unavailable'))
    renderLeaves('/leaves', client)
    fireEvent.click(await screen.findByRole('button', { name: trigger }))
    const alert = await screen.findByRole('alert')
    expect(client.getQueryData(['leave', item.id])).toBeUndefined()
    expect(within(alert).queryByRole('button', { name: i18n.t('common.retry') })).toBeNull()
    expect(screen.queryByRole('link', { name: i18n.t('common.download') })).toBeNull()
  })

  it('does not reopen a dismissed preview when a slow response arrives', async () => {
    const pending = deferred<ApiModule.LeaveRead>()
    vi.mocked(api.getLeave).mockReturnValueOnce(pending.response)
    renderLeaves('/leaves?status=Pending')
    fireEvent.click(await screen.findByRole('button', { name: trigger }))
    await waitFor(() => expect(api.getLeave).toHaveBeenCalledWith(item.id))
    fireEvent.click(screen.getByRole('button', { name: 'Back', hidden: true }))
    await act(async () => pending.resolve({ ...detail, linked_documents: papers }))
    expect(screen.queryByRole('region', { name: i18n.t('viewer.title') })).toBeNull()
    expect(screen.getByTestId('location').textContent).toBe('/leaves?status=Pending')
  })

  it('retries a failed lookup and falls back to details when papers are no longer readable', async () => {
    const client = createClient()
    client.setQueryData(['leave', item.id], { ...detail, linked_documents: papers })
    vi.mocked(api.getLeave).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(detail)
    renderLeaves('/leaves', client)
    fireEvent.click(await screen.findByRole('button', { name: trigger }))
    const retry = await screen.findByRole('button', { name: i18n.t('common.retry') })
    expect(screen.queryByRole('link', { name: i18n.t('common.download') })).toBeNull()
    fireEvent.click(retry)
    await waitFor(() => expect(api.getLeave).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('textbox', { name: i18n.t('leaves.report.notes') })).toBeVisible()
    expect(screen.queryByRole('region', { name: i18n.t('viewer.title') })).toBeNull()
  })
})

describe.each([[390, 844], [844, 390]])('rotating leaves from %ipx to %ipx', (initialWidth, rotatedWidth) => {
  function renderSelected(row = item): void {
    vi.mocked(api.listLeaves).mockResolvedValue({ items: [row], total: 1, limit: 50, offset: 0 })
    vi.mocked(api.getLeave).mockResolvedValue({ ...detail, ...row })
    resize(initialWidth)
    renderLeaves('/leaves?open=7')
  }

  it('keeps the decision reason visible throughout a round trip', async () => {
    renderSelected()
    const notes = { name: i18n.t('leaves.report.notes') }
    const reason = 'Cover is not yet confirmed'
    const originalField = await screen.findByRole('textbox', notes)
    originalField.focus()
    fireEvent.change(originalField, { target: { value: reason } })

    for (const width of [rotatedWidth, initialWidth]) {
      resize(width)
      const field = await screen.findByRole('textbox', notes)
      expect(field).toBeVisible()
      expect(field).toHaveValue(reason)
      expect(field).toHaveFocus()
    }
  })

  it('keeps unsaved date changes in the open leave editor', async () => {
    renderSelected()
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('leaves.edit.action') }))
    const title = { name: i18n.t('leaves.edit.title') }
    const editor = within(await screen.findByRole('dialog', title))
    const start = i18n.t('leaves.edit.startDate')
    const end = i18n.t('leaves.edit.endDate')
    fireEvent.change(editor.getByLabelText(start), { target: { value: '2026-09-03' } })
    fireEvent.change(editor.getByLabelText(end), { target: { value: '2026-09-05' } })

    for (const width of [rotatedWidth, initialWidth]) {
      resize(width)
      const activeEditor = screen.queryByRole('dialog', title)
      expect(activeEditor).toBeVisible()
      const fields = within(activeEditor!)
      expect(fields.getByLabelText(start)).toHaveValue('2026-09-03')
      expect(fields.getByLabelText(end)).toHaveValue('2026-09-05')
    }
  })

  it('keeps the delete confirmation open, then follows the current viewport when dismissed', async () => {
    renderSelected()
    const deleteLabel = { name: i18n.t('common.delete') }
    const confirmLabel = { name: i18n.t('leaves.actions.softDelete') }
    fireEvent.click(await screen.findByRole('button', deleteLabel))

    resize(rotatedWidth)
    expect(screen.queryByRole('button', confirmLabel)).toBeVisible()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('button', confirmLabel)).not.toBeInTheDocument()
    expect(await screen.findByRole('button', deleteLabel)).toBeVisible()
    expect(screen.getByTestId('location')).toHaveTextContent('/leaves?open=7')
    if (rotatedWidth === 390) {
      expect(screen.getByRole('dialog', { name: 'ID 7' })).toBeVisible()
      expect(screen.queryByRole('table', { hidden: true })).not.toBeInTheDocument()
    } else {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Show record details', expanded: true })).toBeVisible()
    }
  })

  it('does not discard National Service dates when a confirmation closes after rotation', async () => {
    renderSelected({ ...item, leave_type: 'National Service' })
    const date = i18n.t('leaves.report.extendCustom')
    fireEvent.change(await screen.findByLabelText(date), { target: { value: '2026-09-19' } })
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.delete') }))

    resize(rotatedWidth)
    fireEvent.keyDown(window, { key: 'Escape' })
    const field = await screen.findByLabelText(date)
    expect(field).toBeVisible()
    expect(field).toHaveValue('2026-09-19')
  })
})

describe('Desktop leave details during register refreshes', () => {
  const emptyPage = { items: [], total: 0, limit: 500, offset: 0 }
  const populatedPage = { ...emptyPage, items: [item], total: 1 }
  const editorTitle = { name: i18n.t('leaves.edit.title') }
  const drawerTitle = { name: 'ID 7' }
  const startLabel = i18n.t('leaves.edit.startDate')

  beforeEach(() => resize(844))

  it('opens details from the row body and leaves the employee profile open on Escape', async () => {
    vi.mocked(api.listLeaves).mockResolvedValue(populatedPage)
    vi.mocked(api.getLeave).mockResolvedValue({
      ...detail, linked_documents: [{ id: 51, template_id: 'Leave Application Form', created_at: item.created_at }],
    })
    renderLeaves('/leaves')
    fireEvent.click(await screen.findByRole('button', { name: 'Test Employee' }))
    const closeProfile = screen.getByRole('button', { name: i18n.t('leaves.report.profileClose') })
    fireEvent.click(screen.getByRole('row', { name: /Test Employee.*Annual Leave/i }))
    await screen.findByRole('button', { name: i18n.t('viewer.openNewTab') })
    expect(screen.getByRole('button', { name: 'Show record details', expanded: true })).toBeVisible()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('region', { name: i18n.t('viewer.title') })).toBeNull())
    expect(closeProfile).toBeVisible()
  })

  it('does not open a fallback from an empty cache while the report is still loading', async () => {
    const register = deferred<typeof populatedPage>()
    const record = deferred<ApiModule.LeaveRead>()
    vi.mocked(api.listLeaves).mockReturnValueOnce(register.response)
    vi.mocked(api.getLeave).mockReturnValueOnce(record.response)
    const client = createClient()
    client.setQueryData(['leaves-list', 'report-all', {}], [])
    renderLeaves('/leaves?open=7', client)

    await waitFor(() => expect(api.listLeaves).toHaveBeenCalledTimes(1))
    await act(async () => record.resolve(detail))
    expect(screen.queryByRole('dialog', drawerTitle)).not.toBeInTheDocument()

    await act(async () => register.resolve(populatedPage))
    expect(await screen.findByRole('button', { name: 'Show record details', expanded: true })).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('waits for a successful report retry before opening a fallback', async () => {
    vi.mocked(api.listLeaves).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(emptyPage)
    const client = createClient()
    client.setQueryData(['leaves-list', 'report-all', {}], [])
    renderLeaves('/leaves?open=7', client)

    expect(await screen.findByText(i18n.t('leaves.refreshFailed'))).toBeVisible()
    expect(screen.queryByRole('dialog', drawerTitle)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.retry') }))
    const drawer = within(await screen.findByRole('dialog', drawerTitle))
    expect(await drawer.findByRole('button', { name: i18n.t('leaves.edit.action') })).toBeVisible()
  })

  it('keeps an open fallback editor when a later report response includes its row', async () => {
    const register = deferred<typeof populatedPage>()
    const record = deferred<ApiModule.LeaveRead>()
    vi.mocked(api.listLeaves).mockResolvedValueOnce(emptyPage).mockReturnValueOnce(register.response)
    vi.mocked(api.getLeave).mockReturnValueOnce(record.response)
    const client = renderLeaves('/leaves?open=7')

    const drawer = within(await screen.findByRole('dialog', drawerTitle))
    await act(async () => record.resolve(detail))
    fireEvent.click(await drawer.findByRole('button', { name: i18n.t('leaves.edit.action') }))
    const editor = await screen.findByRole('dialog', editorTitle)
    fireEvent.change(within(editor).getByLabelText(startLabel), { target: { value: '2026-09-03' } })

    const refresh = client.refetchQueries({ queryKey: ['leaves-list', 'report-all'] })
    await waitFor(() => expect(api.listLeaves).toHaveBeenCalledTimes(2))
    await act(async () => {
      register.resolve(populatedPage)
      await refresh
    })
    await within(screen.getByLabelText(i18n.t('leaves.title'), { selector: '[role="table"]' })).findByText(item.employee_name_en!)
    expect(screen.queryByRole('dialog', editorTitle)).toBeVisible()
    expect(within(editor).getByLabelText(startLabel)).toHaveValue('2026-09-03')

    resize(390)
    expect(within(editor).getByLabelText(startLabel)).toHaveValue('2026-09-03')
    resize(844)
    fireEvent.click(within(editor).getByRole('button', { name: i18n.t('common.cancel') }))
    expect(await screen.findByRole('button', { name: 'Show record details', expanded: true })).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps a dirty inline editor when a filtered report no longer includes its row', async () => {
    const register = deferred<typeof populatedPage>()
    const record = deferred<ApiModule.LeaveRead>()
    vi.mocked(api.listLeaves).mockResolvedValueOnce(populatedPage).mockReturnValueOnce(register.response)
    vi.mocked(api.getLeave).mockReturnValueOnce(record.response)
    const client = renderLeaves('/leaves?on=2026-09-01&open=7')

    fireEvent.click(await screen.findByRole('button', { name: i18n.t('leaves.edit.action') }))
    await act(async () => record.resolve(detail))
    const editor = await screen.findByRole('dialog', editorTitle)
    fireEvent.change(within(editor).getByLabelText(startLabel), { target: { value: '2026-09-03' } })

    vi.mocked(api.getLeave).mockResolvedValue({ ...detail, start_date: '2026-09-02' })
    const otherRow = { ...item, id: 8, employee_id: 'G8', employee_name_en: 'Second Employee' }
    const refresh = client.refetchQueries({ queryKey: ['leaves-list', 'report-all'] })
    await act(async () => {
      register.resolve({ ...populatedPage, items: [otherRow] })
      await refresh
    })
    await screen.findByText(otherRow.employee_name_en)
    expect(screen.queryByRole('dialog', editorTitle)).toBeVisible()
    expect(within(editor).getByLabelText(startLabel)).toHaveValue('2026-09-03')

    fireEvent.click(within(editor).getByRole('button', { name: i18n.t('common.cancel') }))
    const drawer = within(await screen.findByRole('dialog', drawerTitle))
    expect(await drawer.findByRole('button', { name: i18n.t('leaves.edit.action') })).toBeVisible()
    fireEvent.click(drawer.getByRole('button', { name: i18n.t('common.close') }))
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/leaves\?on=2026-09-01$/)
  })
})

describe('Leaves URL state', () => {
  it('opens the National Service dialog from action and closes without leaving Leaves', async () => {
    renderLeaves('/leaves?action=ns-new')
    expect(await screen.findByRole('dialog', { name: 'National Service' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Close service' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/leaves$/))
  })

  it('only shows a filtered empty result after a successful retry', async () => {
    vi.mocked(api.listLeaves).mockRejectedValueOnce(new Error('offline'))
    renderLeaves('/leaves?status=Approved&q=care')
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByText('No leaves match these filters.')).toBeNull()
    expect(screen.queryByText('0 / 0')).toBeNull()
    fireEvent.click(retry)
    expect(await screen.findByText('No leaves match these filters.')).toBeVisible()
    expect(api.listLeaves).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'Approved', q: 'care' }), expect.any(AbortSignal))
  })

  it('keeps the requested filters when loaded from a URL', async () => {
    renderLeaves('/leaves?status=Approved&q=care')
    await waitFor(() => expect(api.listLeaves).toHaveBeenCalledWith(expect.objectContaining({ status: 'Approved', q: 'care' }), expect.any(AbortSignal)))
  })

  it.each([
    ['on=2026-10-23', { on_date: '2026-10-23' }],
    ['end_from=2026-10-23&end_to=2026-10-30', { end_from: '2026-10-23', end_to: '2026-10-30' }],
  ])('passes the dashboard %s filter to the mobile list API', async (search, expected) => {
    renderLeaves(`/leaves?status=Approved&${search}`)
    await waitFor(() => expect(api.listLeaves).toHaveBeenCalledWith(expect.objectContaining({ status: 'Approved', ...expected }), expect.any(AbortSignal)))
  })

  it('loads only the active mobile page, then keeps the overlap scope on load more', async () => {
    const first = Array.from({ length: 50 }, (_, index) => ({
      ...item, id: index + 1, status: 'Approved' as const, end_date: '2026-10-23',
    }))
    vi.mocked(api.listLeaves).mockResolvedValueOnce({ items: first, total: 501, limit: 50, offset: 0 })
    renderLeaves('/leaves?status=Approved&on=2026-10-23')
    expect(await screen.findByText('50 / 501')).toBeVisible()
    expect(screen.queryByRole('table', { hidden: true })).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /Test Employee/ }).length).toBeLessThan(50)
    expect(api.listLeaves).toHaveBeenCalledTimes(1)

    const more = screen.getByRole('button', { name: 'Load more leaves' })
    fireEvent.click(more)
    await waitFor(() => expect(api.listLeaves).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'Approved', on_date: '2026-10-23', offset: 50 }), expect.any(AbortSignal),
    ))
  })

  it('does not confuse a page without status matches with an empty union', async () => {
    vi.mocked(api.listLeaves)
      .mockResolvedValueOnce({ items: [{ ...item, status: 'Rejected' }], total: 3, limit: 50, offset: 0 })
      .mockResolvedValueOnce({
        items: [
          { ...item, id: 8, employee_name_en: 'Pending Employee' },
          { ...item, id: 9, employee_name_en: 'Approved Employee', status: 'Approved' },
        ],
        total: 3, limit: 50, offset: 1,
      })
    renderLeaves('/leaves?status=Pending,Approved')
    const more = await screen.findByRole('button', { name: 'Load more leaves' })
    expect(screen.queryByText('No leaves match these filters.')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Test Employee/ })).not.toBeInTheDocument()
    fireEvent.click(more)
    expect(await screen.findByRole('button', { name: /Pending Employee/ })).toBeVisible()
    expect(screen.getByRole('button', { name: /Approved Employee/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Test Employee/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Load more leaves' })).not.toBeInTheDocument()
  })

  it('commits one settled search and aborts the superseded request', async () => {
    let previousSignal: AbortSignal | undefined
    vi.mocked(api.listLeaves)
      .mockImplementationOnce((_params, signal) => {
        previousSignal = signal
        // The ES2023 lib does not expose Promise.withResolvers.
        return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }))
      })
      .mockResolvedValue({ items: [item], total: 1, limit: 50, offset: 0 })
    renderLeaves('/leaves')
    await waitFor(() => expect(previousSignal).toBeDefined())
    const search = screen.getByRole('searchbox')
    vi.useFakeTimers()
    for (const q of ['t', 'te', 'tes', 'test']) {
      fireEvent.change(search, { target: { value: q } })
      await act(() => vi.advanceTimersByTimeAsync(100))
    }
    expect(api.listLeaves).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(201))
    expect(api.listLeaves).toHaveBeenCalledTimes(2)
    expect(api.listLeaves).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'test' }), expect.any(AbortSignal))
    expect(previousSignal?.aborted).toBe(true)
  })

  it('keeps one selected record and a Back path across the rem breakpoint', async () => {
    vi.mocked(api.listLeaves).mockResolvedValue({ items: [item], total: 1, limit: 50, offset: 0 })
    vi.mocked(api.getLeave).mockResolvedValue({ ...detail, notes: 'Previously saved reason' })
    resize(844, 20)
    renderLeaves('/leaves')
    fireEvent.click(await screen.findByRole('button', { name: /Test Employee/ }))
    const drawer = await screen.findByRole('dialog', { name: 'ID 7' })
    expect(await within(drawer).findByRole('button', { name: 'Approve' })).toBeVisible()
    expect(screen.getByTestId('location')).toHaveTextContent('/leaves?open=7')
    expect(api.listLeaves).toHaveBeenCalledTimes(1)

    resize(844, 16)
    const chevron = await screen.findByRole('button', { name: 'Show record details', expanded: true })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeVisible()
    expect(screen.queryByRole('searchbox', { name: 'Search…' })).not.toBeInTheDocument()
    expect(api.listLeaves).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(chevron).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(chevron)
    resize(390, 16)
    expect(await screen.findByRole('dialog', { name: 'ID 7' })).toBeVisible()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'ID 7' })).getByRole('button', { name: 'Close' }))
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/leaves$/)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('collapses the second desktop row without reopening an original deep link', async () => {
    resize(1440)
    vi.mocked(api.listLeaves).mockResolvedValue({
      items: [item, { ...item, id: 8 }], total: 2, limit: 500, offset: 0,
    })
    renderLeaves('/leaves?open=7')
    fireEvent.click(await screen.findByRole('button', { name: 'Show record details', expanded: false }))
    expect(screen.getByTestId('location')).toHaveTextContent('open=8')
    fireEvent.click(screen.getByRole('button', { name: 'Show record details', expanded: true }))
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/leaves$/)
    expect(screen.queryByRole('button', { name: 'Show record details', expanded: true })).toBeNull()
  })

  it('retains a linked detail across rotation even outside the register filters', async () => {
    renderLeaves('/leaves?status=Approved&open=7')
    expect(await within(screen.getByRole('dialog', { name: 'ID 7' })).findByRole('button', { name: 'Approve' })).toBeVisible()

    resize(844)
    const drawer = within(await screen.findByRole('dialog', { name: 'ID 7' }))
    expect(await drawer.findByRole('button', { name: 'Approve' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Show record details' })).not.toBeInTheDocument()

    fireEvent.click(drawer.getByRole('button', { name: 'Close' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/leaves?status=Approved')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('refreshes the mobile list after a decision without closing the detail', async () => {
    const updated = { ...detail, status: 'Approved' as const }
    vi.mocked(api.listLeaves).mockResolvedValueOnce({ items: [item], total: 1, limit: 50, offset: 0 })
    vi.mocked(api.updateLeave).mockImplementation(async () => {
      vi.mocked(api.getLeave).mockResolvedValue(updated)
      vi.mocked(api.listLeaves).mockResolvedValue({ items: [{ ...item, status: updated.status }], total: 1, limit: 50, offset: 0 })
      return updated
    })
    renderLeaves('/leaves?open=7')
    const drawer = within(await screen.findByRole('dialog', { name: 'ID 7' }))
    fireEvent.click(await drawer.findByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(drawer.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument())
    expect(screen.getByTestId('location')).toHaveTextContent('/leaves?open=7')
    expect(api.listLeaves).toHaveBeenCalledTimes(2)
  })

  it('loads all report pages only after opening the phone print view', async () => {
    const day = todayIso()
    const printable = { ...item, start_date: day, end_date: day, days: 1, status: 'Approved' as const }
    vi.mocked(api.listLeaves)
      .mockResolvedValueOnce({ items: [printable], total: 2, limit: 50, offset: 0 })
      .mockResolvedValueOnce({ items: [printable], total: 2, limit: 500, offset: 0 })
      .mockResolvedValueOnce({
        items: [{ ...printable, id: 8, employee_id: 'G8', employee_name_en: 'Second employee' }],
        total: 2, limit: 500, offset: 1,
      })
    renderLeaves('/leaves?q=Test')
    expect(await screen.findByText('1 / 2')).toBeVisible()
    expect(api.listLeaves).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Report' }))
    expect(await screen.findByText('Second employee')).toBeVisible()
    expect(vi.mocked(api.listLeaves).mock.calls[1][0]?.q).toBeUndefined()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(api.listLeaves).toHaveBeenCalledTimes(3)
    const print = vi.spyOn(window, 'print').mockImplementation(() => {})
    fireEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(print).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Records' }))
    expect(screen.getByRole('searchbox')).toBeVisible()
  })

  it('mounts the desktop print sheet on beforeprint without refetching the report', async () => {
    resize(844)
    const day = todayIso()
    const printable = { ...item, start_date: day, end_date: day, days: 1, status: 'Approved' as const }
    vi.mocked(api.listLeaves).mockResolvedValue({ items: [printable], total: 1, limit: 500, offset: 0 })
    renderLeaves('/leaves')
    expect(await screen.findByRole('button', { name: 'Show record details' })).toBeVisible()
    expect(document.querySelector('.print-leave-report')).toBeNull()

    act(() => window.dispatchEvent(new Event('beforeprint')))
    resize(640)
    expect(document.querySelector('.print-leave-report')).toHaveTextContent('Test Employee')
    expect(api.listLeaves).toHaveBeenCalledTimes(1)
    resize(844)
    act(() => window.dispatchEvent(new Event('afterprint')))
    expect(document.querySelector('.print-leave-report')).toBeNull()
  })

  it('keeps the requested tab when loaded from a URL', () => {
    renderLeaves('/leaves?tab=balance')
    expect(screen.getByRole('tab', { name: /balance/i })).toHaveAttribute('aria-selected', 'true')
  })

  it('opens the Notification editor and preserves existing filters in the URL', () => {
    renderLeaves('/leaves?tab=balance&q=care')
    fireEvent.click(screen.getByRole('tab', { name: 'Notification' }))
    expect(screen.getByRole('tab', { name: 'Notification' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('notification-templates')).toHaveAttribute('data-service', 'leaves')
    expect(screen.getByTestId('location')).toHaveTextContent('/leaves?tab=notification&q=care')
  })

  it('opens the Email draft editor from a shared URL', () => {
    renderLeaves('/leaves?tab=email-draft')
    expect(screen.getByRole('tab', { name: 'Email draft' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('draft-templates')).toHaveAttribute('data-service', 'leaves')
  })

  it('has no template tabs without messages.templates, even from a shared URL', () => {
    caps.has = (capability) => capability !== 'messages.templates'
    renderLeaves('/leaves?tab=email-draft')
    expect(screen.queryByRole('tab', { name: 'Notification' })).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Email draft' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('draft-templates')).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /records/i })).toHaveAttribute('aria-selected', 'true')
  })
})
