import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ScanMatchDialog } from './ScanMatchDialog'
import type { ScanInboxItem } from '../../lib/api'
import * as apiMod from '../../lib/api'
import { toast } from '@/lib/toast'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}))

const denied = new Set<string>()
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: (cap: string) => !denied.has(cap) }) }))
vi.mock('./ScanPdfCanvas', () => ({ default: () => <div data-testid="pdf-canvas" /> }))
vi.mock('@/lib/toast', () => ({ toast: {
  loading: vi.fn(() => 'scan-job'), success: vi.fn(), error: vi.fn(), dismiss: vi.fn(),
} }))

const item = { id: 7, filename: 'scan.pdf', state: 'unrouted' } as unknown as ScanInboxItem

function renderDialog(onClose = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <ScanMatchDialog item={item} onClose={onClose} />
    </QueryClientProvider>,
  )
}

describe('ScanMatchDialog', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    denied.clear()
    vi.clearAllMocks()
    vi.spyOn(apiMod.api, 'scanDocumentUrl').mockReturnValue('/api/v1/scan-inbox/7/document')
    vi.spyOn(apiMod.api, 'listBooks').mockResolvedValue({ items: [], total: 0 } as never)
    vi.spyOn(apiMod.api, 'lookupEmployees').mockResolvedValue({
      items: [{ id: 'G1', name_en: 'Ahmed Ali', name_ar: null }],
      total: 1,
    } as never)
  })

  it('names the dialog, focuses the search and cancels without filing on Escape', () => {
    const close = vi.fn()
    const route = vi.spyOn(apiMod.api, 'routeScanItem')
    renderDialog(close)
    expect(screen.getByRole('dialog', { name: 'scanInbox.match.title' })).toHaveAccessibleDescription('scanInbox.match.description')
    const input = screen.getByRole('textbox')
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(close).toHaveBeenCalledOnce()
    expect(route).not.toHaveBeenCalled()
  })

  it('returns from the zoom viewer to the same search', () => {
    // Image fixture so the viewer renders <img>, not the lazy pdf.js PdfViewer.
    const imgItem = { id: 7, filename: 'scan.jpg', state: 'unrouted' } as unknown as ScanInboxItem
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <ScanMatchDialog item={imgItem} onClose={vi.fn()} />
      </QueryClientProvider>,
    )
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Ahmed' } })
    fireEvent.click(screen.getByRole('button', { name: 'scanInbox.openZoom' }))
    expect(screen.getByRole('dialog', { name: 'viewer.title' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByRole('textbox')).toHaveValue('Ahmed')
  })

  it('does not search inaccessible destinations or file a previous query result', async () => {
    denied.add('books.edit')
    renderDialog()
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'ahmed' } })
    await screen.findByText('Ahmed Ali')
    expect(apiMod.api.listBooks).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'sara' } })
    expect(screen.queryByText('Ahmed Ali')).toBeNull()
  })

  it('searches employees and routes the item on pick', async () => {
    const route = vi.spyOn(apiMod.api, 'routeScanItem').mockResolvedValue({} as never)
    renderDialog()
    fireEvent.change(screen.getByPlaceholderText('scanInbox.match.searchPlaceholder'), {
      target: { value: 'ahmed' },
    })
    const row = await screen.findByText('Ahmed Ali')
    fireEvent.click(row)
    await waitFor(() => expect(route).toHaveBeenCalledWith(7, { employee_id: 'G1' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('scanInbox.toast.filed', {
      id: 'scan-job', description: 'Ahmed Ali', reference: undefined,
    }))
  })

  it('keeps the selected book reference without an Undo action', async () => {
    const route = vi.spyOn(apiMod.api, 'routeScanItem').mockResolvedValue({} as never)
    vi.spyOn(apiMod.api, 'listBooks').mockResolvedValue({
      items: [{ id: 42, ref_number: 'GS-0410', subject: 'Leave' }], total: 1,
    } as never)
    renderDialog()
    fireEvent.change(screen.getByPlaceholderText('scanInbox.match.searchPlaceholder'), {
      target: { value: 'GS-0410' },
    })
    fireEvent.click(await screen.findByText('GS-0410'))
    await waitFor(() => expect(route).toHaveBeenCalledWith(7, { book_id: 42, employee_id: undefined }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0][1]!
    expect(options).toEqual({ id: 'scan-job', reference: 'GS-0410', description: undefined })
  })
})
