import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { RecentDocumentRead, VaultEntry, VaultTree } from '@/lib/api'

import { DocumentsTab } from './DocumentsTab'
import { eligibleFiledPdfs, hasInvalidPathTokens, resolveFiledPdfName } from './profilePdfNaming'

const { mockHasCapability, mockUploadVaultFile, rename, remove } = vi.hoisted(() => ({
  rename: vi.fn(),
  remove: vi.fn(),
  mockHasCapability: vi.fn<(cap: string) => boolean>(() => true),
  mockUploadVaultFile: vi.fn(),
}))

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: mockHasCapability }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && 'count' in opts
        ? `${key}:${String(opts.count)}`
        : opts && 'shown' in opts && 'total' in opts
          ? `${key}:${String(opts.shown)}/${String(opts.total)}`
          : key,
    i18n: { language: 'en' },
  }),
}))

vi.mock('@/lib/api', () => ({
  api: {
    uploadVaultFile: (...args: unknown[]) => mockUploadVaultFile(...args),
    renameProfilePdf: rename,
    deleteVaultFile: remove,
    vaultBase64Url: (empId: string, kind: string, filename: string) =>
      `/api/v1/employees/${empId}/vault/${kind}/${encodeURIComponent(filename)}/download?encoding=base64`,
    vaultDownloadUrl: (empId: string, kind: string, filename: string) =>
      `/api/v1/employees/${empId}/vault/${kind}/${encodeURIComponent(filename)}/download`,
  },
  apiErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('@/components/ui/document-viewer-dialog', () => ({
  DocumentViewerDialog: ({
    items,
    onClose,
  }: {
    items: Array<{ name: string; kind: string; pdfBase64Url?: string; downloadUrl: string }>
    onClose: () => void
  }) => (
    <div
      data-testid="vault-viewer"
      data-name={items[0]?.name}
      data-kind={items[0]?.kind}
      data-b64={items[0]?.pdfBase64Url}
      data-download={items[0]?.downloadUrl}
    >
      <button type="button" onClick={onClose}>
        close-viewer
      </button>
    </div>
  ),
}))

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>
}

const baseDocument: RecentDocumentRead = {
  id: 41,
  template_id: 'violation_notice',
  ref_number: 'REF-41',
  created_at: '2026-08-15T10:00:00Z',
  book_id: 77,
  approval_state: 'approved',
}

const sampleUploadedPdf: VaultEntry = {
  filename: 'Training certificate.pdf',
  kind: 'profile_pdfs',
  size_bytes: 2048,
  modified: '2026-12-08T09:00:00',
  is_pdf: true,
}

function makePdfFile(name: string, content = '%PDF-1.4\nbody'): File {
  return new File([content], name, { type: 'application/pdf' })
}

function renderTab(
  props: Partial<React.ComponentProps<typeof DocumentsTab>> = {},
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const onPreviewDocs = props.onPreviewDocs ?? vi.fn()
  const result = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/employees/G100?tab=documents']}>
        <DocumentsTab
          employeeId="G100"
          docs={[baseDocument]}
          employeeName="Salem Ali"
          onPreviewDocs={onPreviewDocs}
          {...props}
        />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { ...result, qc, onPreviewDocs }
}

beforeEach(() => {
  mockHasCapability.mockReset()
  mockHasCapability.mockReturnValue(true)
  mockUploadVaultFile.mockReset()
  rename.mockReset()
  remove.mockReset()
})

describe('profilePdfNaming helpers', () => {
  it('resolves EN, Arabic, trailing extension, and blank names without .pdf.pdf', () => {
    expect(resolveFiledPdfName('Scan_01.pdf', 'Scan_01')).toBe('Scan_01.pdf')
    expect(resolveFiledPdfName('Scan_01.pdf', '')).toBe('Scan_01.pdf')
    expect(resolveFiledPdfName('Scan_01.pdf', '   ')).toBe('Scan_01.pdf')
    expect(resolveFiledPdfName('Scan_01.pdf', ' .pdf ')).toBe('Scan_01.pdf')
    expect(resolveFiledPdfName('Scan_01.pdf', 'Medical Report')).toBe('Medical Report.pdf')
    expect(resolveFiledPdfName('Scan_01.pdf', 'Medical Report.pdf')).toBe('Medical Report.pdf')
    expect(resolveFiledPdfName('Scan_01.pdf', 'Medical Report.PDF')).toBe('Medical Report.pdf')
    expect(resolveFiledPdfName('Scan_01.pdf', 'Medical Report.pdf.pdf')).toBe('Medical Report.pdf')
    expect(resolveFiledPdfName('Scan_01.pdf', 'تعهد موقّع')).toBe('تعهد موقّع.pdf')
  })

  it('rejects path separators and dot-only names while allowing harmless consecutive dots', () => {
    expect(hasInvalidPathTokens('../secret')).toBe(true)
    expect(hasInvalidPathTokens('..\\secret')).toBe(true)
    expect(hasInvalidPathTokens('nested/file')).toBe(true)
    expect(hasInvalidPathTokens('..')).toBe(true)
    expect(hasInvalidPathTokens('...')).toBe(true)
    expect(hasInvalidPathTokens('Contract..v2')).toBe(false)
    expect(hasInvalidPathTokens('Memo...final')).toBe(false)
  })

  it('filters eligible PDFs only from matching employee profile_pdfs folder', () => {
    const tree: VaultTree = {
      employee_id: 'G100',
      folders: {
        uae_id: [{ filename: 'id.pdf', kind: 'uae_id', size_bytes: 10, modified: '2026-12-01T00:00:00', is_pdf: true }],
        passport: [],
        other: [{ filename: 'legacy.pdf', kind: 'other', size_bytes: 10, modified: '2026-12-01T00:00:00', is_pdf: true }],
        leaves: [],
        violations: [],
        profile_pdfs: [
          { filename: 'older.pdf', kind: 'profile_pdfs', size_bytes: 10, modified: '2026-11-01T00:00:00', is_pdf: true },
          { filename: 'newer.pdf', kind: 'profile_pdfs', size_bytes: 10, modified: '2026-12-01T00:00:00', is_pdf: true },
          { filename: 'stray.png', kind: 'profile_pdfs', size_bytes: 10, modified: '2026-12-02T00:00:00', is_pdf: false },
        ],
      },
    }
    expect(eligibleFiledPdfs(tree, 'G100').map((e) => e.filename)).toEqual(['newer.pdf', 'older.pdf'])
    expect(eligibleFiledPdfs(tree, 'G200')).toEqual([])
  })
})

describe('DocumentsTab', () => {
  it.each([
    {
      label: 'a document linked to a book',
      document: baseDocument,
      buttonName: /REF-41/,
      expectedName: 'REF-41',
    },
    {
      label: 'a document without a book or reference number',
      document: {
        ...baseDocument,
        id: 42,
        template_id: 'leave_application',
        ref_number: '',
        book_id: null,
      },
      buttonName: /leave_application/,
      expectedName: 'leave_application',
    },
  ])('previews $label in place', ({ document, buttonName, expectedName }) => {
    const { onPreviewDocs } = renderTab({ docs: [document] })

    fireEvent.click(screen.getByRole('button', { name: buttonName }))

    expect(onPreviewDocs).toHaveBeenCalledOnce()
    expect(onPreviewDocs).toHaveBeenCalledWith([{ id: document.id, name: expectedName }])
    expect(screen.getByTestId('location')).toHaveTextContent('/employees/G100?tab=documents')
  })

  it('hides upload control for viewer-only users while allowing filter and vault PDF preview', () => {
    mockHasCapability.mockImplementation((cap) => cap !== 'employees.vault.manage')

    renderTab({
      docs: [baseDocument],
      filedPdfs: [sampleUploadedPdf],
    })

    expect(screen.queryByRole('button', { name: 'employee.docs.upload.button' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'employee.docs.rename' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.delete' })).not.toBeInTheDocument()

    // Filter Uploaded shows only the filed PDF with neutral Uploaded provenance.
    fireEvent.click(screen.getByRole('button', { name: 'employee.docs.filters.uploaded' }))
    expect(screen.queryByRole('button', { name: /REF-41/ })).not.toBeInTheDocument()
    const pdfTile = screen.getByRole('button', { name: /Training certificate\.pdf/ })
    expect(pdfTile).toBeInTheDocument()

    // Clicking the uploaded PDF opens DocumentViewerDialog with vault preview/download URLs.
    fireEvent.click(pdfTile)
    const viewer = screen.getByTestId('vault-viewer')
    expect(viewer).toHaveAttribute('data-name', 'Training certificate.pdf')
    expect(viewer).toHaveAttribute('data-kind', 'pdf')
    expect(viewer).toHaveAttribute(
      'data-b64',
      '/api/v1/employees/G100/vault/profile_pdfs/Training%20certificate.pdf/download?encoding=base64',
    )
    expect(viewer).toHaveAttribute(
      'data-download',
      '/api/v1/employees/G100/vault/profile_pdfs/Training%20certificate.pdf/download',
    )
  })

  it('renames only an uploaded PDF and keeps the edit open on a name conflict', async () => {
    rename.mockRejectedValueOnce(new Error('Duplicate name')).mockResolvedValueOnce(undefined)
    renderTab({ filedPdfs: [sampleUploadedPdf] })
    fireEvent.click(screen.getByRole('button', { name: 'employee.docs.rename' }))
    const input = screen.getByRole('textbox')
    const save = screen.getByRole('button', { name: 'common.save' })
    expect(input).toHaveValue('Training certificate')
    expect(save).toBeDisabled()
    fireEvent.change(input, { target: { value: '../other' } })
    expect(save).toBeDisabled()
    fireEvent.change(input, { target: { value: 'Diploma' } })
    fireEvent.click(save)
    expect(await screen.findByRole('alert')).toHaveTextContent('Duplicate name')
    fireEvent.change(input, { target: { value: 'شهادة.pdf' } })
    fireEvent.click(save)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(rename).toHaveBeenLastCalledWith('G100', sampleUploadedPdf.filename, 'شهادة.pdf')
    expect(remove).not.toHaveBeenCalled()
  })

  it('requires confirmation for the named PDF and leaves generated documents alone', async () => {
    renderTab({ filedPdfs: [sampleUploadedPdf] })
    const button = screen.getByRole('button', { name: 'common.delete' })
    fireEvent.click(button)
    expect(screen.getByRole('dialog')).toHaveTextContent(sampleUploadedPdf.filename)
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(button)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'common.delete' }))
    await waitFor(() => expect(remove).toHaveBeenCalledWith('G100', 'profile_pdfs', sampleUploadedPdf.filename))
    expect(screen.getByRole('button', { name: /REF-41/ })).toBeVisible()
  })

  it('shows recent-books hint only in views showing books and never truncates uploaded PDFs', () => {
    const manyUploaded: VaultEntry[] = Array.from({ length: 12 }, (_, idx) => ({
      filename: `Filed-${idx + 1}.pdf`,
      kind: 'profile_pdfs',
      size_bytes: 1000,
      modified: `2026-12-${String(idx + 1).padStart(2, '0')}T10:00:00`,
      is_pdf: true,
    }))

    renderTab({
      docs: [baseDocument],
      totalCount: 15,
      filedPdfs: manyUploaded,
    })

    // All view shows all 12 uploaded PDFs + the generated book AND shows recent-books hint.
    expect(screen.getByRole('button', { name: /Filed-12\.pdf/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Filed-1\.pdf/ })).toBeInTheDocument()
    expect(screen.getByText('employee.docs.showingRecentBooks:1/15')).toBeInTheDocument()

    // Uploaded view hides the recent-books hint.
    fireEvent.click(screen.getByRole('button', { name: 'employee.docs.filters.uploaded' }))
    expect(screen.queryByText(/showingRecentBooks/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Filed-12\.pdf/ })).toBeInTheDocument()

    // Generated view shows the recent-books hint again.
    fireEvent.click(screen.getByRole('button', { name: 'employee.docs.filters.generated' }))
    expect(screen.getByText('employee.docs.showingRecentBooks:1/15')).toBeInTheDocument()
  })

  it('renders read error distinct from empty state and supports retry', () => {
    const onRetryVault = vi.fn()
    renderTab({
      docs: [],
      filedPdfs: [],
      vaultError: true,
      onRetryVault,
    })

    expect(screen.getByRole('alert')).toHaveTextContent('employee.docs.vaultLoadError')
    expect(screen.queryByText('employee.docs.empty')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    expect(onRetryVault).toHaveBeenCalledOnce()
  })

  it('still shows Upload PDF button on an empty profile', () => {
    renderTab({ docs: [], filedPdfs: [] })
    expect(screen.getByText('employee.docs.empty')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'employee.docs.upload.button' })).toBeInTheDocument()
  })

  it('supports editable per-file names (EN, Arabic, trailing .pdf, blank) and rejects non-PDFs', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')

    mockUploadVaultFile.mockImplementation(
      async (_empId: string, _kind: string, _file: File, docName: string) => ({
        filename: docName,
        kind: 'profile_pdfs',
        size_bytes: 100,
        modified: '2026-12-09T10:00:00',
        is_pdf: true,
      }),
    )

    renderTab({ docs: [], filedPdfs: [] }, qc)

    fireEvent.click(screen.getByRole('button', { name: 'employee.docs.upload.button' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('G100')).toBeInTheDocument()

    const fileInput = within(dialog).getByLabelText('employee.docs.upload.choose')
    // Mix one non-PDF and four valid PDFs.
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File(['hello'], 'notes.txt', { type: 'text/plain' }),
          makePdfFile('scan_1.pdf'),
          makePdfFile('scan_2.pdf'),
          makePdfFile('scan_3.pdf'),
          makePdfFile('KeepMe.pdf'),
        ],
      },
    })

    // Non-PDF triggers inline error and is NOT added to the queue.
    expect(within(dialog).getByRole('alert')).toHaveTextContent('employee.docs.upload.invalidPdfOnly')
    const rows = within(dialog).getAllByTestId('pdf-queue-item')
    expect(rows).toHaveLength(4)

    // Each row is prefilled with its stem and shows original filename context.
    const inputs = rows.map((row) => within(row).getByRole('textbox'))
    expect(inputs.map((el) => (el as HTMLInputElement).value)).toEqual([
      'scan_1',
      'scan_2',
      'scan_3',
      'KeepMe',
    ])
    expect(within(rows[0]).getByText('scan_1.pdf')).toBeInTheDocument()

    // Edit names independently: EN, Arabic, trailing .pdf, blank.
    fireEvent.change(inputs[0], { target: { value: 'Medical Report' } })
    fireEvent.change(inputs[1], { target: { value: 'تعهد موقّع' } })
    fireEvent.change(inputs[2], { target: { value: 'Safety Certificate.pdf' } })
    fireEvent.change(inputs[3], { target: { value: '   ' } })

    fireEvent.click(within(dialog).getByRole('button', { name: 'employee.docs.upload.submit' }))

    await waitFor(() => {
      expect(mockUploadVaultFile).toHaveBeenCalledTimes(4)
    })

    expect(mockUploadVaultFile.mock.calls.map((c) => [c[0], c[1], (c[2] as File).name, c[3]])).toEqual([
      ['G100', 'profile_pdfs', 'scan_1.pdf', 'Medical Report.pdf'],
      ['G100', 'profile_pdfs', 'scan_2.pdf', 'تعهد موقّع.pdf'],
      ['G100', 'profile_pdfs', 'scan_3.pdf', 'Safety Certificate.pdf'],
      ['G100', 'profile_pdfs', 'KeepMe.pdf', 'KeepMe.pdf'],
    ])

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['vault', 'G100'] })
    expect(screen.getByText('employee.docs.upload.filedFeedback:4')).toHaveAttribute('role', 'status')
  })

  it('preserves edited names on partial failure and retries only failed files without duplicating successes', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')

    let secondAttempt = false
    mockUploadVaultFile.mockImplementation(
      async (_empId: string, _kind: string, file: File, docName: string) => {
        if (file.name === 'b.pdf' && !secondAttempt) {
          throw new Error('Server busy')
        }
        return {
          filename: docName,
          kind: 'profile_pdfs',
          size_bytes: 120,
          modified: '2026-12-09T10:00:00',
          is_pdf: true,
        }
      },
    )

    renderTab({ docs: [], filedPdfs: [] }, qc)
    fireEvent.click(screen.getByRole('button', { name: 'employee.docs.upload.button' }))
    const dialog = await screen.findByRole('dialog')

    const fileInput = within(dialog).getByLabelText('employee.docs.upload.choose')
    fireEvent.change(fileInput, {
      target: { files: [makePdfFile('a.pdf'), makePdfFile('b.pdf'), makePdfFile('c.pdf')] },
    })

    const rows = within(dialog).getAllByTestId('pdf-queue-item')
    fireEvent.change(within(rows[0]).getByRole('textbox'), { target: { value: 'First Doc' } })
    fireEvent.change(within(rows[1]).getByRole('textbox'), { target: { value: 'Preserved Name' } })
    fireEvent.change(within(rows[2]).getByRole('textbox'), { target: { value: 'Third Doc' } })

    fireEvent.click(within(dialog).getByRole('button', { name: 'employee.docs.upload.submit' }))

    await waitFor(() => {
      expect(mockUploadVaultFile).toHaveBeenCalledTimes(3)
    })

    // Dialog stays open after partial failure; vault was already invalidated for the 2 successes.
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['vault', 'G100'] })

    const afterRows = within(dialog).getAllByTestId('pdf-queue-item')
    // Succeeded items are locked/done; failed item keeps its edited name and shows its error.
    expect(within(afterRows[0]).getByRole('textbox')).toBeDisabled()
    expect(within(afterRows[1]).getByRole('textbox')).toHaveValue('Preserved Name')
    expect(within(afterRows[1]).getByRole('textbox')).not.toBeDisabled()
    expect(within(afterRows[1]).getByRole('alert')).toHaveTextContent('Server busy')
    expect(within(afterRows[2]).getByRole('textbox')).toBeDisabled()

    // Retry failed ONLY uploads b.pdf with its preserved name.
    secondAttempt = true
    mockUploadVaultFile.mockClear()
    fireEvent.click(within(dialog).getByRole('button', { name: 'employee.docs.upload.retryFailed' }))

    await waitFor(() => {
      expect(mockUploadVaultFile).toHaveBeenCalledTimes(1)
    })
    expect(mockUploadVaultFile.mock.calls[0]?.[2]).toBeInstanceOf(File)
    expect((mockUploadVaultFile.mock.calls[0]?.[2] as File).name).toBe('b.pdf')
    expect(mockUploadVaultFile.mock.calls[0]?.[3]).toBe('Preserved Name.pdf')

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })
})
