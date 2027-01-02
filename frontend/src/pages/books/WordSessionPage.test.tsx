import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useLocation } from 'react-router-dom'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import ar from '@/locales/ar.json'
import { api, ApiError } from '@/lib/api'
import { toast } from '@/lib/toast'
import type { BookRead, WordSessionDetailRead } from '@/lib/api'
import { WordSessionPage } from './WordSessionPage'

void i18n.use(initReactI18next).init({ lng: 'ar', resources: { ar: { translation: ar } }, interpolation: { escapeValue: false } })
const capabilities = vi.hoisted(() => ({ templates: true, booksView: true, booksLedger: true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    has: (cap: string) => cap === 'books.templates'
      ? capabilities.templates
      : cap === 'books.view'
        ? capabilities.booksView
        : cap === 'books.ledger'
          ? capabilities.booksLedger
          : true,
  }),
}))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn(() => 'loading-toast'), dismiss: vi.fn() } }))
vi.mock('@/pages/application/DocPdfCanvas', () => ({ default: ({ pdfUrl }: { pdfUrl: string }) => <div data-testid="paper" data-url={pdfUrl} /> }))
vi.mock('@/components/books/SavedRecordActions', () => ({ SavedRecordActions: ({ bookId }: { bookId: number }) => <div>saved:{bookId}</div> }))

const session: WordSessionDetailRead = {
  book_id: 42, ref_number: '1/5/GSSG/141', token: 'tok', filename: 'book.docx',
  word_url: 'ms-word:ofe|u|https://gssg.lan/dav/tok/book.docx', dav_url: 'https://gssg.lan/dav/tok/book.docx',
  created_at: '2026-10-12T10:00:00Z', last_put_at: null, template_name: 'نموذج.docx',
  subject: 'التصاريح الأمنية', recipient_name: 'مدير الموارد البشرية', cc: ['الإدارة'],
}
const book: BookRead = {
  id: 42, ref_number: session.ref_number, category_id: 'GS',
  category: { id: 'GS', name_ar: 'عام', name_en: 'General', requires_approval: false, prefix: 'G' },
  subject: session.subject, direction: null, stamp_style: null, approval_state: 'none',
  created_at: session.created_at, deleted_at: null, priority: 'Normal', is_draft: false,
  voided_at: null, edit_session: null, classification_code: '1/5', is_word_book: true,
  service_id: 'General Book', versions: [], doc_manager_has_signature: false, current_template_id: null,
  included_papers_revision: 0, included_papers_fixed_page_count: 0, included_papers_total_page_count: 0,
  access_scope: 'full', can_write: true, can_author: true, can_sign: false, can_review: false,
  confidentiality: 'general', can_send: true, can_change_confidentiality: true,
  can_forward_to_branch: false,
  can_rebuild_vehicle_letter: false,
  submitted_by_name: 'SAEED ALHARBI', submitted_by_name_ar: 'سعيد الحربي', submitted_by_g: 'G1234',
  submitted_by_title: 'Clerk', submitted_by_title_ar: 'كاتب',
}

function Destination(): React.JSX.Element {
  const location = useLocation()
  return <output aria-label="destination">{location.pathname}{location.search}</output>
}

function setup(state?: unknown, under: string[] = []) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[...under, { pathname: '/books/42/word', state }]} initialIndex={under.length}><Routes><Route path="/books/:id/word" element={<WordSessionPage />} /><Route path="/books/word-templates/:sessionId" element={<div>template-session</div>} /><Route path="*" element={<Destination />} /></Routes></MemoryRouter></QueryClientProvider>)
  return qc
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  capabilities.templates = true
  capabilities.booksView = true
  capabilities.booksLedger = true
  vi.spyOn(api, 'getBook').mockResolvedValue(book)
  vi.spyOn(api, 'getWordSession').mockResolvedValue(session)
  vi.spyOn(api, 'getWordSaveStatus').mockResolvedValue({ last_put_at: null })
  vi.spyOn(api, 'listBookClassifications').mockResolvedValue({ items: [{ code: '1/5', tab: 5, name_ar: 'الإدارة', name_en: 'Administration', unit_ar: 'الموارد البشرية' }] })
  // Refused for a preparer outside the places this user may choose from.
  vi.spyOn(api, 'getEmployeeLookup').mockRejectedValue(new ApiError(404, 'EMPLOYEE_NOT_FOUND', 'Not found'))
})

describe('WordSessionPage in Arabic', () => {
  it('isolates the ref, preserves the Word anchor and disables Finish and draft template before the first save', async () => {
    setup()
    const ref = await screen.findByText(session.ref_number)
    expect(ref.tagName).toBe('BDI')
    expect(ref).toHaveAttribute('dir', 'ltr')
    expect(await screen.findByText('سعيد الحربي')).toHaveAttribute('dir', 'auto')
    expect(screen.getByText('G1234')).toHaveAttribute('dir', 'ltr')
    expect(screen.getByText('كاتب')).toBeVisible()
    expect(screen.getByRole('link', { name: 'فتح في Word' })).toHaveAttribute('href', session.word_url)
    expect(screen.getByRole('button', { name: 'حفظ الكتاب' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'حفظ كقالب' })).toBeDisabled()
    expect(screen.getByText('الموارد البشرية')).toBeVisible()
    expect(screen.queryByText('Administration')).not.toBeInTheDocument()
    expect(screen.queryByText('SAEED ALHARBI')).not.toBeInTheDocument()
    expect(screen.getByText('نموذج')).toBeVisible()
  })

  it('keeps the open session and its dialog when a refresh fails', async () => {
    const qc = setup()
    await userEvent.click(await screen.findByRole('button', { name: 'إنشاء قالب جديد' }))
    expect(screen.getByRole('dialog')).toBeVisible()
    vi.mocked(api.getWordSession).mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'down'))
    await qc.invalidateQueries({ queryKey: ['word-session'] })
    expect(await screen.findByText(ar.common.refreshFailed)).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeVisible()
  })

  it('hides draft template controls without books.templates', async () => {
    capabilities.templates = false
    setup()
    await screen.findByText(session.ref_number)
    expect(screen.queryByRole('button', { name: 'حفظ كقالب' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'إنشاء قالب جديد' })).not.toBeInTheDocument()
  })

  it('saves the current draft as a template with the book id and subject-prefilled name', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getWordSession).mockResolvedValue({ ...session, last_put_at: '2026-10-12T10:05:00Z' })
    vi.spyOn(api, 'saveBookAsTemplate').mockResolvedValue({ name: 'التصاريح الأمنية.docx', modified_at: session.created_at, kind: 'custom' })
    const qc = setup()
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    const save = await screen.findByRole('button', { name: 'حفظ كقالب' })
    await waitFor(() => expect(save).toBeEnabled())
    await user.click(save)
    expect(screen.getByRole('textbox', { name: 'اسم القالب' })).toHaveValue(session.subject)
    await user.click(screen.getByRole('button', { name: 'حفظ' }))
    await waitFor(() => expect(api.saveBookAsTemplate).toHaveBeenCalledWith(42, session.subject))
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['word-templates'] }))
  })

  it('updates working-document details and save history when a Word save arrives', async () => {
    const qc = setup()
    await screen.findByText(session.subject!)
    vi.mocked(api.getWordSession).mockResolvedValue({ ...session, subject: 'موضوع مُعدّل', last_put_at: '2026-10-12T10:05:00Z' })
    qc.setQueryData(['word-save-status', session.token], { last_put_at: '2026-10-12T10:05:00Z' })
    expect(await screen.findByText('موضوع مُعدّل')).toBeVisible()
    expect(screen.getByRole('button', { name: 'حفظ الكتاب' })).toBeEnabled()
    expect(screen.getByText('اضغط «حفظ الكتاب» هنا').closest('li')).toHaveAttribute('aria-current', 'step')
    expect(await screen.findByTestId('paper')).toHaveAttribute('data-url', api.wordSessionPreviewUrl(42, '2026-10-12T10:05:00Z'))
  })

  it('shows the finished record after refresh with no active session', async () => {
    vi.mocked(api.getWordSession).mockRejectedValue(new ApiError(409, 'NO_ACTIVE_SESSION', 'No active session'))
    vi.mocked(api.getBook).mockResolvedValue({ ...book, versions: [{ template_id: 'General Book', pdf_url: '/final.pdf', docx_url: '/final.docx' }] } as BookRead)
    setup()
    expect(await screen.findByText('saved:42')).toBeVisible()
    expect(await screen.findByTestId('paper')).toHaveAttribute('data-url', '/final.pdf')
    expect(screen.getByRole('button', { name: 'حفظ كقالب' })).toBeVisible()
    expect(api.getWordSaveStatus).not.toHaveBeenCalled()
  })

  it('stays on the page with final PDF and template save after Finish', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getWordSession).mockResolvedValue({ ...session, last_put_at: '2026-10-12T10:05:00Z' })
    vi.spyOn(api, 'finishWordSession').mockResolvedValue({ ...book, versions: [{ template_id: 'General Book', pdf_url: '/final.pdf', docx_url: '/final.docx' }] } as BookRead)
    setup()
    const finish = await screen.findByRole('button', { name: 'حفظ الكتاب' })
    await waitFor(() => expect(finish).toBeEnabled())
    await user.click(finish)
    expect(await screen.findByText('saved:42')).toBeVisible()
    await waitFor(() => expect(screen.getByTestId('paper')).toHaveAttribute('data-url', '/final.pdf'))
    expect(screen.getByRole('button', { name: 'حفظ كقالب' })).toBeVisible()
    expect(toast.loading).toHaveBeenCalledWith(ar.books.word.finishing)
    expect(toast.success).toHaveBeenCalledWith(ar.books.word.finished, { id: 'loading-toast', reference: session.ref_number })
  })

  it('morphs finish loading into an error when saving fails', async () => {
    vi.mocked(api.getWordSession).mockResolvedValue({ ...session, last_put_at: '2026-10-12T10:05:00Z' })
    vi.spyOn(api, 'finishWordSession').mockRejectedValue(new Error('failed'))
    setup()
    const finish = await screen.findByRole('button', { name: 'حفظ الكتاب' })
    await waitFor(() => expect(finish).toBeEnabled())
    await userEvent.click(finish)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.any(String), { id: 'loading-toast', reference: session.ref_number }))
    expect(toast.loading).toHaveBeenCalledWith(ar.books.word.finishing)
  })

  describe('started by New book on the Ledger Books desk', () => {
    const fromFolder = { booksLedgerReturn: { box: 'inbox', folder: 3 } }
    const finished = { ...book, versions: [{ template_id: 'General Book', pdf_url: '/final.pdf', docx_url: '/final.docx' }] } as BookRead

    async function finish(state: unknown): Promise<void> {
      vi.mocked(api.getWordSession).mockResolvedValue({ ...session, last_put_at: '2026-10-12T10:05:00Z' })
      vi.spyOn(api, 'finishWordSession').mockResolvedValue(finished)
      setup(state)
      const button = await screen.findByRole('button', { name: 'حفظ الكتاب' })
      await waitFor(() => expect(button).toBeEnabled())
      await userEvent.click(button)
    }
    async function discard(state?: unknown, under?: string[]): Promise<void> {
      vi.spyOn(api, 'discardWordSession').mockResolvedValue({ ...book, voided_at: '2026-10-12T10:06:00Z' })
      setup(state, under)
      await userEvent.click(await screen.findByRole('button', { name: ar.books.word.discard }))
      await userEvent.click(await screen.findByRole('button', { name: ar.books.word.discardConfirmLabel }))
    }

    it('returns to the same folder with the finished book open', async () => {
      await finish(fromFolder)
      expect(await screen.findByLabelText('destination')).toHaveTextContent('/ledger?tab=books&folder=3&book=42')
      expect(toast.success).toHaveBeenCalledWith(ar.books.word.finished, { id: 'loading-toast', reference: session.ref_number })
    })

    it.each(['finish', 'discard'])('does not replace a new task when a late %s completes', async (action) => {
      let settle!: (book: BookRead) => void
      const result = new Promise<BookRead>((resolve) => { settle = resolve })
      vi.mocked(api.getWordSession).mockResolvedValue({ ...session, last_put_at: session.created_at })
      const request = action === 'finish'
        ? vi.spyOn(api, 'finishWordSession').mockReturnValue(result)
        : vi.spyOn(api, 'discardWordSession').mockReturnValue(result)
      const router = createMemoryRouter([
        { path: '/books/:id/word', element: <WordSessionPage /> },
        { path: '*', element: <Destination /> },
      ], { initialEntries: [{ pathname: '/books/42/word', state: fromFolder }] })
      render(<QueryClientProvider client={new QueryClient()}><RouterProvider router={router} /></QueryClientProvider>)
      const label = action === 'finish' ? ar.books.word.finish : ar.books.word.discard
      const button = await screen.findByRole('button', { name: label })
      await waitFor(() => expect(button).toBeEnabled())
      await userEvent.click(button)
      if (action === 'discard') {
        await userEvent.click(await screen.findByRole('button', { name: ar.books.word.discardConfirmLabel }))
      }
      await waitFor(() => expect(request).toHaveBeenCalledWith(42))
      await act(async () => { await router.navigate('/employees') })
      await act(async () => { settle(finished); await result })
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      expect(screen.getByLabelText('destination')).toHaveTextContent(/^\/employees$/)
    })

    it('stays on the Word page when saving fails', async () => {
      vi.mocked(api.getWordSession).mockResolvedValue({ ...session, last_put_at: '2026-10-12T10:05:00Z' })
      vi.spyOn(api, 'finishWordSession').mockRejectedValue(new Error('failed'))
      setup(fromFolder)
      const button = await screen.findByRole('button', { name: 'حفظ الكتاب' })
      await waitFor(() => expect(button).toBeEnabled())
      await userEvent.click(button)
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      expect(screen.getByRole('button', { name: 'حفظ الكتاب' })).toBeVisible()
      expect(screen.queryByLabelText('destination')).not.toBeInTheDocument()
    })

    it('returns to the same folder, without a book, after discarding', async () => {
      await discard(fromFolder)
      expect(await screen.findByLabelText('destination')).toHaveTextContent(/^\/ledger\?tab=books&folder=3$/)
      expect(api.discardWordSession).toHaveBeenCalledWith(42)
    })

    it('discards onto the desk entry already in history instead of adding a second one', async () => {
      window.history.replaceState({ idx: 1 }, '')
      try {
        await discard(fromFolder, ['/ledger?folder=3&tab=books'])
        expect(await screen.findByLabelText('destination')).toHaveTextContent(/^\/ledger\?folder=3&tab=books$/)
      } finally {
        window.history.replaceState(null, '')
      }
    })

    it('keeps the session when the discard is cancelled', async () => {
      vi.spyOn(api, 'discardWordSession')
      setup(fromFolder)
      await userEvent.click(await screen.findByRole('button', { name: ar.books.word.discard }))
      await userEvent.click(await screen.findByRole('button', { name: ar.common.cancel }))
      expect(api.discardWordSession).not.toHaveBeenCalled()
      expect(screen.getByRole('link', { name: 'فتح في Word' })).toBeVisible()
      expect(screen.queryByLabelText('destination')).not.toBeInTheDocument()
    })

    it('discards a standalone session to Records, as before', async () => {
      await discard()
      expect(await screen.findByLabelText('destination')).toHaveTextContent(/^\/books$/)
    })

    it.each([
      ['a path instead of a desk place', { booksLedgerReturn: '/settings' }],
      ['a place that smuggles another page', { booksLedgerReturn: { box: 'inbox', folder: '3&tab=email' } }],
    ])('ignores %s and stays on the finished record', async (_label, state) => {
      await finish(state)
      expect(await screen.findByText('saved:42')).toBeVisible()
      expect(screen.queryByLabelText('destination')).not.toBeInTheDocument()
    })

    it('does not send a user without Books Ledger access to the Ledger', async () => {
      capabilities.booksLedger = false
      await finish(fromFolder)
      expect(await screen.findByText('saved:42')).toBeVisible()
      expect(screen.queryByLabelText('destination')).not.toBeInTheDocument()
    })
  })

  it('creates a new template Word session and navigates to it', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'createTemplateSession').mockResolvedValue({ id: 9, name: 'قالب.docx', token: 'tpl', filename: 'قالب.docx', word_url: 'ms-word:ofe|u|https://gssg.lan/dav/tpl/template.docx', dav_url: 'https://gssg.lan/dav/tpl/template.docx', created_at: session.created_at, last_put_at: null })
    setup()
    await user.click(await screen.findByRole('button', { name: 'إنشاء قالب جديد' }))
    await user.type(screen.getByRole('textbox', { name: 'اسم القالب' }), 'قالب')
    await user.click(screen.getByRole('button', { name: 'إنشاء القالب' }))
    expect(await screen.findByText('template-session')).toBeVisible()
    expect(api.createTemplateSession).toHaveBeenCalledWith('قالب')
  })
})
