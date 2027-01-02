import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'

import { ApiError } from '@/lib/api'
import { AuthContext, type AuthContextValue } from '@/lib/authContext'
import { feedbackApi } from '@/lib/feedback'
import i18n from '@/lib/i18n'
import { PageError } from './PageError'

beforeEach(async () => {
  vi.spyOn(feedbackApi, 'solutions').mockResolvedValue([])
  await i18n.changeLanguage('en')
})

function show(error: unknown, retry: () => unknown = vi.fn()): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthContext.Provider value={{ status: 'anon', user: null } as unknown as AuthContextValue}>
        <MemoryRouter><PageError error={error} retry={retry} /></MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  )
}

it.each([new TypeError('Failed to fetch'), new ApiError(503, 'UNAVAILABLE', 'raw server text')])(
  'blames the connection, never the link, and allows one try at a time: %s', async (error) => {
    let finish = (): void => {}
    const retry = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    show(error, retry)
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('pageError.body'))
    expect(screen.queryByText(/raw server text/)).not.toBeInTheDocument()
    const button = screen.getByRole('button', { name: i18n.t('common.retry') })
    await userEvent.click(button)
    expect(button).toBeDisabled()
    finish()
    await vi.waitFor(() => expect(button).toBeEnabled())
    expect(retry).toHaveBeenCalledOnce()
  })

it.each([403, 404])('shows a refused or missing record (%i) as unavailable, with nothing to retry', (status) => {
  show(new ApiError(status, 'X', 'You lack permission'))
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(i18n.t('notFound.title'))
  expect(screen.queryByRole('button', { name: i18n.t('common.retry') })).not.toBeInTheDocument()
  expect(screen.getByRole('banner')).not.toHaveTextContent(/permission|access/i)
})

it('gives the reason when the server gave one', () => {
  show(new ApiError(409, 'CONFLICT', 'This draft was already finished'))
  expect(screen.getByRole('alert')).toHaveTextContent('This draft was already finished')
})
