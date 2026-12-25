import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import type * as ApiModule from '@/lib/api'
import { api, type FormPapers } from '@/lib/api'
import i18n from '@/lib/i18n'

import { FormPapersSection } from './FormPapersSection'

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return { ...actual, api: { ...actual.api, listTemplates: vi.fn(), getFormPapers: vi.fn(), updateFormPapers: vi.fn() } }
})
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

function renderSection(papers: FormPapers): void {
  vi.mocked(api.getFormPapers).mockResolvedValue(papers)
  let saved = papers
  vi.mocked(api.updateFormPapers).mockImplementation(async (changes) => {
    const forms = Object.entries({ ...saved.forms, ...changes.forms }).filter(([, paper]) => paper)
    saved = { protect_only: changes.protect_only ?? saved.protect_only, forms: Object.fromEntries(forms) as FormPapers['forms'] }
    return saved
  })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FormPapersSection />
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  vi.clearAllMocks()
  await i18n.changeLanguage('en')
  vi.mocked(api.listTemplates).mockResolvedValue({
    items: [
      { id: 'Leave Application Form', name_en: 'Leave application', name_ar: 'طلب إجازة' },
      { id: 'General Book', name_en: 'General book', name_ar: 'كتاب عام' },
    ],
  } as never)
})

it('sets one form by hand and puts it back to automatic', async () => {
  const user = userEvent.setup()
  renderSection({ protect_only: false, forms: { 'General Book': 'gssg' } })

  expect(await screen.findByLabelText('General book')).toHaveValue('gssg')
  await user.selectOptions(screen.getByLabelText('Leave application'), 'Protect')
  // Only the change: the page may be older than another admin's choice.
  expect(api.updateFormPapers).toHaveBeenLastCalledWith({ forms: { 'Leave Application Form': 'protect' } })
  await waitFor(() => expect(screen.getByLabelText('Leave application')).toHaveValue('protect'))
  await user.selectOptions(screen.getByLabelText('General book'), 'Automatic')
  expect(api.updateFormPapers).toHaveBeenLastCalledWith({ forms: { 'General Book': null } })
})

it('shows what the server holds after a failed save, and keeps the list through a failed refresh', async () => {
  const user = userEvent.setup()
  renderSection({ protect_only: false, forms: {} })
  const leave = await screen.findByLabelText('Leave application')

  // Saved, but the answer was lost on the way back.
  vi.mocked(api.updateFormPapers).mockRejectedValueOnce(new Error('offline'))
  vi.mocked(api.getFormPapers).mockResolvedValue({ protect_only: false, forms: { 'Leave Application Form': 'protect' } })
  await user.selectOptions(leave, 'Protect')
  await waitFor(() => expect(screen.getByLabelText('Leave application')).toHaveValue('protect'))

  vi.mocked(api.updateFormPapers).mockRejectedValueOnce(new Error('offline'))
  vi.mocked(api.getFormPapers).mockClear().mockRejectedValue(new Error('503'))
  await user.selectOptions(screen.getByLabelText('General book'), 'GSSG')
  await waitFor(() => expect(api.getFormPapers).toHaveBeenCalled())
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(screen.getByLabelText('Leave application')).toHaveValue('protect')
})

it('sets every form at once, the browser prints included', async () => {
  const user = userEvent.setup()
  renderSection({ protect_only: false, forms: { 'General Book': 'gssg' } })

  expect(await screen.findByLabelText('All forms')).toHaveDisplayValue('Different per form')
  await user.selectOptions(screen.getByLabelText('All forms'), 'GSSG')
  const { forms } = vi.mocked(api.updateFormPapers).mock.lastCall![0]
  expect(forms).toMatchObject({ 'Leave Application Form': 'gssg', 'Security Permit': 'gssg', 'Monthly Time Sheet': 'gssg' })
  await waitFor(() => expect(screen.getByLabelText('All forms')).toHaveValue('gssg'))
})

it('moves every form to Protect only after a confirmation, and keeps the choices for the way back', async () => {
  const user = userEvent.setup()
  renderSection({ protect_only: false, forms: { 'General Book': 'gssg' } })

  await user.click(await screen.findByRole('checkbox', { name: 'Print every form for Protect' }))
  expect(api.updateFormPapers).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Move all forms' }))
  expect(api.updateFormPapers).toHaveBeenLastCalledWith({ protect_only: true })
  await waitFor(() => expect(screen.queryByLabelText('General book')).not.toBeInTheDocument())

  await user.click(screen.getByRole('checkbox', { name: 'Print every form for Protect' }))
  expect(api.updateFormPapers).toHaveBeenLastCalledWith({ protect_only: false })
  expect(await screen.findByLabelText('General book')).toHaveValue('gssg')
})
