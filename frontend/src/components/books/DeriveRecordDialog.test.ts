import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { api, ApiError, type BookRead, type WordSessionRead } from '@/lib/api'
import { toast } from '@/lib/toast'
import { DeriveRecordDialog } from './DeriveRecordDialog'
import { deriveLevels } from './derive-levels'

describe('derive level floor', () => {
  it('keeps non-general originals above general and attached secret originals secret', () => {
    for (const attached of [true, false]) {
      expect(deriveLevels('general', attached)).toEqual(['general', 'personal', 'secret', 'directed'])
      expect(deriveLevels('directed', attached)).toEqual(['personal', 'secret', 'directed'])
      expect(deriveLevels('personal', attached)).toEqual(['personal', 'secret', 'directed'])
    }
    expect(deriveLevels('secret', true)).toEqual(['secret'])
    expect(deriveLevels('secret', false)).toEqual(['personal', 'secret', 'directed'])
  })
})

const navigate = vi.hoisted(() => vi.fn())
vi.mock('react-router-dom', async () => ({ ...await vi.importActual('react-router-dom'), useNavigate: () => navigate }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
vi.mock('@/lib/authContext', async (original) => ({ ...(await original<object>()), useAuth: () => ({ user: { role: 'admin' } }) }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => true }) }))
vi.mock('@/lib/toast', () => ({ toast: { loading: vi.fn(() => 'loading-toast'), dismiss: vi.fn(), error: vi.fn() } }))
vi.mock('@/components/application/fields/ClassificationField', () => ({ ClassificationField: () => null }))

const book = { id: 42, ref_number: 'GS-0410', confidentiality: 'general', classification_code: '1/5', access_scope: 'full' } as BookRead
function renderDerive(qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  return render(createElement(DeriveRecordDialog, { book, kind: 'reply', open: true, onOpenChange: vi.fn() }), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(MemoryRouter, null, createElement(QueryClientProvider, { client: qc }, children)),
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.spyOn(api, 'listManagers').mockResolvedValue([{ id: 5, name_en: 'Chosen Manager', active: true, user_id: 50 }] as never)
})

async function chooseManager(): Promise<void> {
  await screen.findByRole('option', { name: 'Chosen Manager' })
  fireEvent.change(screen.getByRole('combobox', { name: 'books.approval.signingManager' }), { target: { value: '5' } })
}

describe('signing manager list', () => {
  it('cannot reply for a manager deactivated after they were chosen', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderDerive(qc)
    await chooseManager()
    const reply = screen.getByRole('button', { name: 'books.thread.reply' })
    expect(reply).toBeEnabled()

    vi.mocked(api.listManagers).mockResolvedValue([] as never)
    await qc.invalidateQueries({ queryKey: ['managers'] })

    await waitFor(() => expect(reply).toBeDisabled())
    expect(screen.getByText('application.signerDropped')).toBeVisible()
  })

  it('says that it did not load and loads it on retry', async () => {
    vi.mocked(api.listManagers).mockRejectedValueOnce(new Error('offline'))
    renderDerive()
    expect(await screen.findByRole('alert')).toHaveTextContent('application.pickerLoadError')

    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))

    await chooseManager()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'books.thread.reply' })).toBeEnabled()
  })
})

describe('derive Word opening toast', () => {
  it('dismisses loading before navigating to the derived session', async () => {
    vi.spyOn(api, 'deriveBook').mockResolvedValue({ book_id: 43 } as WordSessionRead)
    renderDerive()
    expect(screen.getByRole('button', { name: 'books.thread.reply' })).toBeDisabled()
    await chooseManager()
    fireEvent.click(screen.getByRole('button', { name: 'books.thread.reply' }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/books/43/word'))
    expect(toast.loading).toHaveBeenCalledWith('books.word.opening')
    expect(toast.dismiss).toHaveBeenCalledWith('loading-toast')
  })

  it('morphs opening into the translated error on failure', async () => {
    vi.spyOn(api, 'deriveBook').mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Forbidden'))
    renderDerive()
    expect(screen.getByRole('button', { name: 'books.thread.reply' })).toBeDisabled()
    await chooseManager()
    fireEvent.click(screen.getByRole('button', { name: 'books.thread.reply' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('books.thread.errors.forbidden', { id: 'loading-toast', reference: book.ref_number }))
    expect(toast.dismiss).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })
})
