import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import type { BookRead, IncludedPaperRead, IncludedPapersPreviewRead } from '@/lib/api'
import { registerPdfCachePurger } from '@/lib/pdfCachePurge'

import en from '@/locales/en.json'
import ar from '@/locales/ar.json'
import { IncludedPapersDialog } from './IncludedPapersDialog'

const language = vi.hoisted(() => ({ current: 'en' }))
const rights = vi.hoisted(() => ({ stage: true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => cap !== 'documents.generate' || rights.stage }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown> & { defaultValue?: string }) => {
      const attachments = language.current === 'ar' ? ar.application.attachments : en.application.attachments
      const attachmentKey = key.replace('application.attachments.', '') as keyof typeof attachments
      return (options?.defaultValue ?? attachments[attachmentKey] ?? key).replace(
        /\{\{(\w+)\}\}/g,
        (_, name: string) => String(options?.[name] ?? `{{${name}}}`),
      )
    },
    i18n: { language: language.current },
  }),
}))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn(() => 'loading-toast'), dismiss: vi.fn() } }))
vi.mock('@/pages/application/DocPdfCanvas', () => ({
  default: ({ pdfBase64 }: { pdfBase64?: string }) => (
    <div data-testid="pdf-preview">{pdfBase64 ? 'preview PDF' : 'current PDF'}</div>
  ),
}))

const embedded: IncludedPaperRead = {
  id: '11111111-1111-1111-1111-111111111111',
  original_name: 'required.pdf',
  slot_key: 'medical_certificate',
  media_type: 'application/pdf',
  size: 100,
  page_count: 2,
  added_by_user_id: 1,
  added_at: '2026-08-10T08:00:00Z',
  page_start: null,
  page_end: null,
  embedded_in_signed_base: true,
}

const book = {
  id: 9,
  ref_number: 'HR-0467',
  subject: 'Leave Application Form',
  approval_state: 'approved',
  included_papers_revision: 3,
  included_papers_fixed_page_count: 2,
  included_papers_history: [
    {
      actor_user_id: 2,
      actor_name: 'Records manager',
      revision_before: 2,
      revision_after: 3,
      added: ['required.pdf'],
      removed: ['old.pdf'],
      replaced: [{ from_name: 'before.pdf', to_name: 'after.pdf' }],
      reordered: ['required.pdf', 'after.pdf'],
      created_at: '2026-08-10T09:00:00Z',
    },
    {
      actor_user_id: 3,
      actor_name: 'Minimal manager',
      revision_before: 1,
      revision_after: 2,
      removed: ['legacy.pdf'],
      created_at: '2026-08-09T09:00:00Z',
    },
  ],
  included_papers_total_page_count: 4,
  included_papers: [embedded],
}

function wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  return createElement(
    QueryClientProvider,
    { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
    children,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
  rights.stage = true
})

describe('IncludedPapersDialog', () => {
  it('allows reordering existing papers without exposing staging or replacement', async () => {
    rights.stage = false
    const a = { ...embedded, embedded_in_signed_base: false, original_name: 'first.pdf' }
    const b = { ...a, id: '22222222-2222-2222-2222-222222222222', original_name: 'second.pdf' }
    const preview = vi.spyOn(api, 'previewIncludedPapers').mockResolvedValue({
      revision: 3, fixed_page_count: 2, total_page_count: 6, papers: [b, a], pdf_base64: 'JVBERi0=',
    })
    render(<IncludedPapersDialog open onOpenChange={vi.fn()} book={{ ...book, included_papers: [a, b] }} currentPdfUrl="/current.pdf" />, { wrapper })
    expect(document.querySelector('input[type=file]')).toBeNull()
    expect(screen.queryByRole('button', { name: en.application.attachments.fromRecords })).toBeNull()
    expect(screen.queryByRole('button', { name: /Replace/ })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Move second.pdf up' }))
    await userEvent.click(screen.getByRole('button', { name: 'Review PDF' }))
    expect(preview).toHaveBeenCalledWith(9, { revision: 3, items: [{ id: b.id }, { id: a.id }] })
  })

  it.each([
    { width: 1440, lang: 'en', source: 'record_document' },
    { width: 390, lang: 'en', source: 'record_attachment' },
    { width: 1440, lang: 'ar', source: 'record_attachment' },
    { width: 390, lang: 'ar', source: 'record_document' },
  ] as const)('adds $source from Records at $width px in $lang', async ({ width, lang, source }) => {
    const originalWidth = window.innerWidth
    const originalDir = document.documentElement.dir
    window.innerWidth = width
    language.current = lang
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr'
    const strings = lang === 'ar' ? ar.application.attachments : en.application.attachments
    const paperId = '33333333-3333-4333-8333-333333333333'
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(paperId)
    vi.spyOn(api, 'listBooks').mockResolvedValue({
      items: [
        { ...book, versions: [{ version_no: 1, document_id: 4 }] },
        { id: 10, ref_number: 'REF-10', subject: 'Source record', approval_state: 'approved', versions: [{ version_no: 1, document_id: 5 }], attachment_paths: ['scans/proof.pdf'] },
      ],
      total: 2,
    } as never)
    const staged = { token: 'record-token', filename: source === 'record_document' ? 'REF-10.pdf' : 'proof.pdf', size: 200 }
    const stageSpy = vi.spyOn(api, 'stageAttachmentFromRecord').mockResolvedValue(staged)
    const previewSpy = vi.spyOn(api, 'previewIncludedPapers').mockResolvedValue({
      revision: 3, fixed_page_count: 2, total_page_count: 5,
      papers: [embedded], pdf_base64: 'JVBERi0=',
    })
    const user = userEvent.setup()
    try {
      render(<IncludedPapersDialog open onOpenChange={vi.fn()} book={book} currentPdfUrl="/current.pdf" />, { wrapper })
      await user.click(screen.getByRole('button', { name: 'PDF order' }))
      const fromRecords = screen.getByRole('button', { name: strings.fromRecords })
      expect(fromRecords).toHaveClass('min-h-11')
      expect(fromRecords.parentElement).toHaveClass('flex-wrap')
      await user.click(fromRecords)
      const picker = screen.getByRole('dialog', { name: strings.pickerTitle })
      expect(within(picker).queryByText(book.ref_number)).not.toBeInTheDocument()
      await user.click(await within(picker).findByRole('button', { name: /REF-10/ }))
      await user.click(within(picker).getByRole('button', {
        name: source === 'record_document' ? strings.pickerGenerated : 'proof.pdf',
      }))
      expect(await screen.findByText(staged.filename)).toBeVisible()
      expect(screen.queryByRole('dialog', { name: strings.pickerTitle })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'PDF order' })).toHaveAttribute('aria-pressed', 'true')
      expect(stageSpy).toHaveBeenCalledWith({
        book_id: 10, source, attachment_index: source === 'record_attachment' ? 0 : null,
      })
      await user.click(screen.getByRole('button', { name: 'Review PDF' }))
      expect(previewSpy).toHaveBeenCalledWith(book.id, {
        revision: 3,
        items: [{ id: embedded.id }, { id: paperId, staged_token: staged.token, original_name: staged.filename }],
      })
    } finally {
      window.innerWidth = originalWidth
      document.documentElement.dir = originalDir
      language.current = 'en'
    }
  })

  it('keeps the form and embedded paper fixed, then reviews and saves one ordered package', async () => {
    const paperId = '33333333-3333-4333-8333-333333333333'
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(paperId)
    const user = userEvent.setup()
    const late = new File(['image'], 'passport.jpg', { type: 'image/jpeg' })
    const staged = {
      token: '22222222-2222-2222-2222-222222222222',
      filename: late.name,
      size: late.size,
    }
    const preview: IncludedPapersPreviewRead = {
      revision: 3,
      fixed_page_count: 2,
      total_page_count: 5,
      papers: [
        embedded,
        {
          ...embedded,
          id: paperId,
          original_name: staged.filename,
          slot_key: null,
          media_type: late.type,
          size: staged.size,
          page_count: 1,
          page_start: 5,
          page_end: 5,
          embedded_in_signed_base: false,
        },
      ],
      pdf_base64: 'JVBERi0=',
    }
    vi.spyOn(api, 'stageAttachment').mockResolvedValue(staged)
    vi.spyOn(api, 'previewIncludedPapers').mockResolvedValue(preview)
    const saveSpy = vi
      .spyOn(api, 'saveIncludedPapers')
      .mockResolvedValue(undefined as unknown as BookRead)
    const onOpenChange = vi.fn()
    const purge = vi.fn()
    const unregister = registerPdfCachePurger(purge)
    render(
      <IncludedPapersDialog
        open
        onOpenChange={onOpenChange}
        book={book}
        currentPdfUrl="/api/v1/documents/4/download?format=pdf"
      />,
      { wrapper },
    )

    expect(screen.getByText('Generated form')).toBeVisible()
    expect(screen.getAllByText('required.pdf').length).toBeGreaterThan(0)
    expect(screen.getByText('Fixed in signed PDF')).toBeVisible()
    expect(screen.getByText('Records manager')).toBeVisible()
    expect(screen.getByText('Minimal manager')).toBeVisible()
    expect(screen.getByText('Added:')).toBeVisible()
    expect(screen.getAllByText('Removed:')).toHaveLength(2)
    expect(screen.getByText('Replaced:')).toBeVisible()
    expect(screen.getByText('with')).toHaveClass('sr-only')
    expect(screen.getByText('→')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByText('Reordered:')).toBeVisible()
    expect(screen.getByText('Reordered:').parentElement).toHaveTextContent(
      'Reordered: required.pdf, after.pdf',
    )
    expect(screen.queryByRole('button', { name: 'Remove required.pdf' })).not.toBeInTheDocument()
    expect(screen.queryByText('Not reviewed yet')).not.toBeInTheDocument()

    await user.upload(screen.getByLabelText('Add PDF or images'), late)
    expect(await screen.findByText('passport.jpg')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByText('Discard unsaved changes?')).toBeVisible()
    expect(screen.getByText('Your changes have not been saved.')).toBeVisible()
    expect(onOpenChange).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(screen.queryByText('Discard unsaved changes?')).not.toBeInTheDocument()
    // Changed but not reviewed: Save stays focusable and says why (aria-disabled, not `disabled`).
    const saveBlocked = screen.getByRole('button', { name: 'Save combined PDF' })
    expect(saveBlocked).toHaveAttribute('aria-disabled', 'true')
    expect(saveBlocked).toHaveAccessibleDescription('Review the PDF to see your changes before saving.')
    expect(screen.getByText('Preview is out of date — Review PDF')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Review PDF' }))
    await waitFor(() => expect(screen.getByTestId('pdf-preview')).toHaveTextContent('preview PDF'))
    expect(screen.getByRole('button', { name: 'Save combined PDF' })).not.toHaveAttribute('aria-disabled')

    await user.click(screen.getByRole('button', { name: 'Save combined PDF' }))
    expect(saveSpy).toHaveBeenCalledWith(9, {
      revision: 3,
      items: [
        { id: embedded.id },
        { id: paperId, staged_token: staged.token, original_name: staged.filename },
      ],
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    // The package PDF now differs under the same URL: cached bytes must go.
    expect(purge).toHaveBeenCalledTimes(1)
    unregister()
  })

  it('keeps Review and Save reachable from the Preview tab, with a reason while nothing changed', async () => {
    const user = userEvent.setup()
    const previewSpy = vi.spyOn(api, 'previewIncludedPapers')
    const saveSpy = vi.spyOn(api, 'saveIncludedPapers')
    render(
      <IncludedPapersDialog
        open
        onOpenChange={vi.fn()}
        book={book}
        currentPdfUrl="/api/v1/documents/4/download?format=pdf"
      />,
      { wrapper },
    )

    // The footer is not inside the PDF-order panel, so switching to the Preview tab cannot hide it.
    const orderPanel = screen.getByRole('region', { name: 'PDF order' })
    expect(within(orderPanel).queryByRole('button', { name: 'Save combined PDF' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    const save = screen.getByRole('button', { name: 'Save combined PDF' })
    const review = screen.getByRole('button', { name: 'Review PDF' })

    expect(review).toHaveAttribute('aria-disabled', 'true')
    expect(save).toHaveAttribute('aria-disabled', 'true')
    expect(review).toHaveAccessibleDescription('No changes to review.')
    expect(save).toHaveAccessibleDescription('No changes to review.')
    await user.click(review)
    await user.click(save)
    expect(previewSpy).not.toHaveBeenCalled()
    expect(saveSpy).not.toHaveBeenCalled()
    expect(screen.queryByText('Preview is out of date — Review PDF')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
  })
})
