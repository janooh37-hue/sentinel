import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'

import { api, ApiError, type PaletteResult } from '@/lib/api'
import i18n from '@/lib/i18n'
import { CommandPalette } from './CommandPalette'

const found = (name: string): PaletteResult => ({
  people: [{ id: 'G1', name_en: name, path: '/employees/G1', actions: [{ key: 'new_leave', path: '/services/leave_application', params: { employee_id: 'G1' } }] }],
  records: [],
  pages: [],
  actions: [],
})
const Where = () => <output>{useLocation().pathname}</output>
const show = (onClose: () => void = () => undefined) =>
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <CommandPalette onClose={onClose} />
      </QueryClientProvider>
      <Where />
    </MemoryRouter>,
  )

beforeEach(async () => {
  vi.restoreAllMocks()
  await i18n.changeLanguage('en')
})

it('returns to the previous field on Escape', async () => {
  vi.spyOn(api, 'searchPalette').mockResolvedValue(found('Salem'))
  render(<input aria-label="Subject" />)
  const field = screen.getByLabelText('Subject')
  field.focus()
  const palette = show(() => palette.unmount())
  await screen.findByText('Salem')
  expect(screen.getByRole('combobox')).toHaveFocus()
  await userEvent.keyboard('{Escape}')
  await vi.waitFor(() => expect(field).toHaveFocus())
})

it('opens the person first, not one of the actions for them', async () => {
  vi.spyOn(api, 'searchPalette').mockResolvedValue(found('Salem'))
  show()
  await screen.findByText('Salem')
  await userEvent.keyboard('{Enter}')
  expect(document.querySelector('output')).toHaveTextContent('/employees/G1')
})

it('keeps the answer to what is typed now when an older one arrives late', async () => {
  const answers: Record<string, (value: PaletteResult) => void> = {}
  vi.spyOn(api, 'searchPalette').mockImplementation((q) => new Promise((done) => { answers[q] = done }))
  show()
  const box = screen.getByRole('combobox')
  await userEvent.type(box, 'a')
  await vi.waitFor(() => expect(answers.a).toBeDefined())
  await userEvent.type(box, 'b')
  await vi.waitFor(() => expect(answers.ab).toBeDefined())
  await act(async () => answers.ab(found('New answer')))
  await act(async () => answers.a(found('Old answer')))
  expect(screen.getByText('New answer')).toBeInTheDocument()
  expect(screen.queryByText('Old answer')).not.toBeInTheDocument()
})

it('limits pasted text to a query the search endpoint accepts', async () => {
  const user = userEvent.setup()
  const query = 'a'.repeat(128)
  const search = vi.spyOn(api, 'searchPalette').mockResolvedValueOnce(found('Salem')).mockResolvedValue(found('Ali'))
  show()
  await screen.findByText('Salem')
  await user.paste(`${query}b`)
  await screen.findByText('Ali')
  expect(search).toHaveBeenLastCalledWith(query, expect.any(AbortSignal))
  expect(screen.getByRole('combobox')).toHaveValue(query)
})

it('does not run a leftover from the question before', async () => {
  vi.spyOn(api, 'searchPalette').mockResolvedValueOnce(found('Salem')).mockReturnValue(new Promise(() => undefined))
  show()
  await screen.findByText('Salem')
  await userEvent.type(screen.getByRole('combobox'), '9004{Enter}')
  expect(document.querySelector('output')).toHaveTextContent(/^\/$/)
})

it.each(['click', 'Enter'])('retries a failed search with %s', async (method) => {
  const search = vi.spyOn(api, 'searchPalette').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(found('Salem'))
  show()
  const retry = await screen.findByRole('button', { name: 'Retry' })
  if (method === 'click') await userEvent.click(retry)
  else {
    await userEvent.tab()
    expect(retry).toHaveFocus()
    await userEvent.keyboard('{Enter}')
  }
  expect(await screen.findByText('Salem')).toBeInTheDocument()
  expect(screen.getByRole('combobox')).toHaveFocus()
  expect(search).toHaveBeenCalledTimes(2)
})

it.each([401, 403])('discards old results after a %i and cannot replay them', async (status) => {
  vi.spyOn(api, 'searchPalette')
    .mockResolvedValueOnce(found('Salem'))
    .mockRejectedValueOnce(new ApiError(status, 'DENIED', 'Access lost'))
    .mockReturnValue(new Promise(() => undefined))
  show()
  await screen.findByText('Salem')
  const box = screen.getByRole('combobox')
  await userEvent.type(box, 'x')
  await screen.findByRole('alert')
  expect(screen.queryByText('Salem')).not.toBeInTheDocument()
  await userEvent.keyboard('{Backspace}{Enter}')
  expect(document.querySelector('output')).toHaveTextContent(/^\/$/)
})

it('names the result list in the active language', async () => {
  vi.spyOn(api, 'searchPalette').mockResolvedValue(found('Salem'))
  show()
  await screen.findByText('Salem')
  expect(screen.getByRole('listbox')).toHaveAccessibleName(i18n.t('palette.title'))
})
