import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import i18n from 'i18next'
import { ApiError, api } from '@/lib/api'
import ar from '@/locales/ar.json'
import { EmployeeEditPage } from './EmployeeEditPage'
import { EmployeeNotes } from './EmployeeNotes'

const { has } = vi.hoisted(() => ({ has: vi.fn<(cap: string) => boolean>(() => true) }))
vi.mock('@/lib/authContext', async (load) => ({
  ...(await load<object>()),
  useAuth: () => ({ status: 'authed', user: { id: 7 } }),
}))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has }) }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const employee = { id: 'G100', name_en: 'John Doe', name_ar: 'جون دو', status: 'Active', former_ids: ['G099'], contact: '0501234567', updated_at: '2026-12-01T10:00:00' }
const detail = { employee, recent_documents: [], recent_leaves: [], recent_violations: [], recent_sms: [], recent_activity: [], missing_fields: [], completeness: { filled: 10, tracked: 14 }, stats: { documents: 0, leaves_taken_days: 0, violations: 0, ledger_count: 0 } }
function LocationProbe() {
  const location = useLocation()
  return <output data-testid="edit-location">{location.pathname}</output>
}
function renderPage(client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/employees/G100/edit']}><Routes><Route path="/employees/:id/edit" element={<EmployeeEditPage />} /><Route path="/employees/:id" element={<div>Employee file</div>} /></Routes><LocationProbe /></MemoryRouter></QueryClientProvider>)
}
beforeEach(async () => {
  await i18n.changeLanguage('en')
  vi.restoreAllMocks()
  has.mockReturnValue(true)
  vi.spyOn(api, 'getEmployeeDetail').mockResolvedValue(detail as never)
  vi.spyOn(api, 'updateEmployee').mockResolvedValue(employee as never)
  vi.spyOn(api, 'getEmployeeIdChangePreview').mockResolvedValue({ new_id: 'G200', status: 'ok', owner_id: null, owner_name_en: null, owner_name_ar: null, impact: [{ key: 'documents', count: 2 }, { key: 'leaves', count: 0 }] } as never)
  vi.spyOn(api, 'changeEmployeeId').mockResolvedValue({ ...employee, id: 'G200', former_ids: ['G099', 'G100'] } as never)
})

describe('dedicated employee edit page', () => {
  it('keeps edits through a failed refresh and retry, but removes the form if access is revoked', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderPage(client)
    const name = await screen.findByRole('textbox', { name: 'Name (English)' })
    fireEvent.change(name, { target: { value: 'Edited name' } })
    vi.mocked(api.getEmployeeDetail).mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', ''))
    const refresh = () => client.invalidateQueries({ queryKey: ['employee-detail', 'G100'] })
    await act(refresh)
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(name).toHaveValue('Edited name')
    fireEvent.click(retry)
    await waitFor(() => expect(retry).not.toBeInTheDocument())
    expect(screen.getByRole('textbox', { name: 'Name (English)' })).toHaveValue('Edited name')
    vi.mocked(api.getEmployeeDetail).mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', ''))
    await act(refresh)
    await waitFor(() => expect(screen.queryByDisplayValue('Edited name')).not.toBeInTheDocument())
  })

  it('renders the correction-only task in Arabic in the main content', async () => {
    i18n.addResourceBundle('ar', 'translation', ar)
    await i18n.changeLanguage('ar')
    has.mockImplementation((cap) => cap === 'employees.change_id')
    renderPage()
    expect(await screen.findByRole('heading', { name: 'تصحيح رقم الموظف' })).toBeInTheDocument()
    const panel = within(screen.getByRole('main')).getByRole('region', { name: 'تصحيح رقم الموظف' })
    expect(within(panel).getByLabelText('الرقم الصحيح')).toBeInTheDocument()
    expect(screen.getAllByRole('textbox')).toHaveLength(1)
    expect(api.updateEmployee).not.toHaveBeenCalled()
  })

  it('offers only number correction without profile-edit permission and keeps it after success', async () => {
    has.mockImplementation((cap) => cap === 'employees.change_id')
    vi.mocked(api.getEmployeeDetail).mockImplementation(async (id) => ({ ...detail, employee: { ...employee, id } }) as never)
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Correct employee number' })).toBeInTheDocument()
    expect(within(screen.getByRole('main')).getByRole('region', { name: 'Correct employee number' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Name (English)' })).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Correct number'), { target: { value: 'G200' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Correct transposed digits' } })
    fireEvent.change(screen.getByLabelText('Type G200 again to confirm'), { target: { value: 'G200' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change G100 to G200' }))
    expect(await screen.findByText(/Employee number changed from G100 to G200/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Name (English)' })).not.toBeInTheDocument()
    expect(api.updateEmployee).not.toHaveBeenCalled()
  })

  it('hides the entire correction workflow without employees.change_id', async () => {
    has.mockImplementation((cap) => cap !== 'employees.change_id')
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Edit employee information' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Correct employee number' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Correct employee number' })).not.toBeInTheDocument()
    expect(api.getEmployeeIdChangePreview).not.toHaveBeenCalled()
  })

  it('opens the inline correction panel with the capability and blocks a taken preview', async () => {
    vi.mocked(api.getEmployeeIdChangePreview).mockResolvedValue({ new_id: 'G200', status: 'taken', owner_id: 'G200', owner_name_en: 'Mary Smith', owner_name_ar: 'مريم', impact: [] } as never)
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Correct employee number' }))
    const panel = screen.getByRole('region', { name: 'Correct employee number' })
    fireEvent.change(within(panel).getByLabelText('Correct number'), { target: { value: 'G200' } })
    expect(await within(panel).findByText(/already belongs to \u2068?Mary Smith/)).toBeInTheDocument()
    expect(within(panel).getByRole('link', { name: 'Open that record' })).toHaveAttribute('href', '/employees/G200')
    expect(within(panel).getByRole('button', { name: 'Continue' })).toBeDisabled()
    expect(api.changeEmployeeId).not.toHaveBeenCalled()
  })

  it('reviews changed fields and submits only after Confirm and save', async () => {
    renderPage()
    const name = await screen.findByRole('textbox', { name: 'Name (English)' })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(name, { target: { value: 'John Smith' } })
    expect(screen.getByText('Was:')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const tray = await screen.findByRole('region', { name: 'Review changes before saving' })
    expect(within(tray).getByRole('rowheader', { name: 'Name (English)' })).toBeInTheDocument()
    expect(within(tray).getByRole('cell', { name: 'John Doe' })).toBeInTheDocument()
    expect(within(tray).getByRole('cell', { name: 'John Smith' })).toBeInTheDocument()
    expect(api.updateEmployee).not.toHaveBeenCalled()
    fireEvent.click(within(tray).getByRole('button', { name: 'Keep editing' }))
    expect(screen.queryByRole('region', { name: 'Review changes before saving' })).not.toBeInTheDocument()
    expect(api.updateEmployee).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(api.updateEmployee).toHaveBeenCalledWith('G100', expect.objectContaining({ name_en: 'John Smith' })))
    expect(await screen.findByText('Employee file')).toBeInTheDocument()
    expect(screen.getByTestId('edit-location')).toHaveTextContent('/employees/G100')
  })

  it('keeps the draft on a 409 and reloads fresh values only on request', async () => {
    const fresh = { ...employee, contact: '0507777777', updated_at: '2026-12-02T10:00:00' }
    vi.mocked(api.getEmployeeDetail)
      .mockResolvedValueOnce(detail as never)
      .mockResolvedValueOnce({ ...detail, employee: fresh } as never)
    vi.mocked(api.updateEmployee).mockRejectedValueOnce(
      new ApiError(409, 'EMPLOYEE_CHANGED', 'Changed meanwhile'),
    )
    renderPage()
    const contact = await screen.findByRole('textbox', { name: 'Contact' })
    fireEvent.change(contact, { target: { value: '0509999999' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveFocus())
    expect(screen.getByRole('alert')).toHaveTextContent(/changes were not saved/i)
    expect(screen.getByRole('textbox', { name: 'Contact' })).toHaveValue('0509999999')
    expect(api.updateEmployee).toHaveBeenCalledWith(
      'G100',
      expect.objectContaining({ contact: '0509999999', seen_at: '2026-12-01T10:00:00' }),
    )
    expect(api.updateEmployee).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Load latest values' }))
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Contact' })).toHaveValue('0507777777'),
    )
    expect(screen.queryByText(/changes were not saved/i)).not.toBeInTheDocument()
  })

  it('moves to the review and the not-saved notice however late they are drawn, and again on a second refusal', async () => {
    vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
    vi.mocked(api.updateEmployee).mockRejectedValue(new ApiError(409, 'EMPLOYEE_CHANGED', 'Changed meanwhile'))
    renderPage()
    const contact = await screen.findByRole('textbox', { name: 'Contact' })
    fireEvent.change(contact, { target: { value: '0509999999' } })
    // A busy device can run the next frame before React has drawn what it has to focus.
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((run) => { run(0); return 0 })
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      const heading = await screen.findByRole('heading', { name: 'Review changes before saving' })
      await waitFor(() => expect(heading).toHaveFocus())
      const confirm = screen.getByRole('button', { name: 'Confirm and save' })
      fireEvent.click(confirm)
      await waitFor(() => expect(screen.getByRole('alert')).toHaveFocus())
      confirm.focus()
      fireEvent.click(confirm)
      await waitFor(() => expect(api.updateEmployee).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(screen.getByRole('alert')).toHaveFocus())
    } finally {
      frame.mockRestore()
    }
  })

  it('requires the reason and matching number, then replaces the edit URL and shows confirmation', async () => {
    const client = new QueryClient()
    vi.spyOn(api, 'listEmployeeNotes').mockResolvedValue({ items: [] })
    const notes = (id: string) => render(<QueryClientProvider client={client}><EmployeeNotes employeeId={id} /></QueryClientProvider>)
    const before = notes('G100')
    fireEvent.change(await screen.findByRole('textbox', { name: 'Notes' }), { target: { value: 'Call later' } })
    before.unmount()
    vi.mocked(api.getEmployeeDetail).mockImplementation(async (id) => ({ ...detail, employee: id === 'G200' ? { ...employee, id: 'G200', former_ids: ['G099', 'G100'] } : employee }) as never)
    let confirm!: () => void
    const pending = new Promise<void>((resolve) => { confirm = resolve })
    vi.mocked(api.changeEmployeeId).mockImplementationOnce(async () => {
      await pending
      return { ...employee, id: 'G200', former_ids: ['G099', 'G100'] } as never
    })
    const editor = renderPage(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Correct employee number' }))
    fireEvent.change(screen.getByLabelText('Correct number'), { target: { value: 'g200' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(screen.getByText('Generated documents')).toBeInTheDocument()
    expect(screen.queryByText('Leave records')).not.toBeInTheDocument()
    expect(screen.getByText(/Documents already issued keep G100/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    const apply = screen.getByRole('button', { name: 'Change G100 to G200' })
    expect(apply).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Correct transposed digits' } })
    fireEvent.change(screen.getByLabelText('Type G200 again to confirm'), { target: { value: 'G201' } })
    expect(apply).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Type G200 again to confirm'), { target: { value: 'G200' } })
    fireEvent.click(apply)
    await waitFor(() => expect(api.changeEmployeeId).toHaveBeenCalledWith('G100', { new_id: 'G200', reason: 'Correct transposed digits' }))
    const reopened = notes('G100')
    const draft = await within(reopened.container).findByRole('textbox', { name: 'Notes' })
    expect(draft).toHaveValue('Call later')
    expect(draft).toHaveProperty('readOnly', true)
    reopened.unmount()
    confirm()
    expect(await screen.findByText(/Employee number changed from G100 to G200/)).toBeInTheDocument()
    expect(screen.getByTestId('edit-location')).toHaveTextContent('/employees/G200/edit')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss confirmation' }))
    expect(screen.queryByText(/Employee number changed from G100 to G200/)).not.toBeInTheDocument()
    editor.unmount()
    notes('G200')
    try {
      expect(await screen.findByRole('textbox', { name: 'Notes' })).toHaveValue('Call later')
    } finally {
      client.clear()
    }
  })

  it('blocks the correction while profile edits are unsaved until they are discarded', async () => {
    renderPage()
    const contact = await screen.findByRole('textbox', { name: 'Contact' })
    fireEvent.change(contact, { target: { value: '0509876543' } })
    fireEvent.click(screen.getByRole('button', { name: 'Correct employee number' }))
    const panel = screen.getByRole('region', { name: 'Correct employee number' })
    fireEvent.change(within(panel).getByLabelText('Correct number'), { target: { value: 'G200' } })
    await waitFor(() => expect(within(panel).getByRole('button', { name: 'Continue' })).toBeEnabled())
    fireEvent.click(within(panel).getByRole('button', { name: 'Continue' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'Continue' }))
    fireEvent.change(within(panel).getByLabelText('Reason'), { target: { value: 'Correct transposed digits' } })
    fireEvent.change(within(panel).getByLabelText('Type G200 again to confirm'), { target: { value: 'G200' } })
    const apply = within(panel).getByRole('button', { name: 'Change G100 to G200' })
    expect(within(panel).getByRole('alert')).toHaveTextContent(/unsaved changes/)
    expect(apply).toBeDisabled()
    fireEvent.submit(apply.closest('form')!)
    expect(api.changeEmployeeId).not.toHaveBeenCalled()
    fireEvent.click(within(panel).getByRole('button', { name: 'Discard unsaved changes' }))
    expect(await screen.findByRole('textbox', { name: 'Contact' })).toHaveValue('0501234567')
    await waitFor(() => expect(apply).toBeEnabled())
    expect(within(panel).queryByRole('alert')).not.toBeInTheDocument()
  })
})
