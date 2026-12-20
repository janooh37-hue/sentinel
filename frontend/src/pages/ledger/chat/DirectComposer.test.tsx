import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import '@/lib/i18n'
import { DirectComposer } from './DirectComposer'
import { directApi, type ChatDraft } from './directApi'
import { directDraftKey } from './directDraft'

const warn = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
const saved: ChatDraft = { id: 42, revision: 3, body: 'Original', files: [], records: [], hidden_records: 0 }
const text = 'Please review tomorrow'

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.spyOn(directApi, 'draft').mockImplementation(async id => id === 12 ? saved : null)
  const view = (userId: number, threadId: number) => (
    <QueryClientProvider client={client}>
      <DirectComposer key={`${userId}:${threadId}`} userId={userId} threadId={threadId} onSend={vi.fn()} onPreview={vi.fn()} />
    </QueryClientProvider>
  )
  const mounted = render(view(1, 12))
  return { client, switchTo: (user: number, thread: number) => mounted.rerender(view(user, thread)) }
}

afterEach(() => { vi.restoreAllMocks() })

it('retains an offline edit only for its author and thread, and retries against the original revision', async () => {
  const save = vi.spyOn(directApi, 'save').mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...saved, body: text, revision: 4 })
  const { client, switchTo } = mount()
  const field = await screen.findByRole('textbox')
  fireEvent.change(field, { target: { value: text } })
  fireEvent.blur(field)
  await screen.findByRole('alert')
  switchTo(1, 13)
  expect(await screen.findByRole('textbox')).toHaveValue('')
  switchTo(2, 12)
  expect(await screen.findByRole('textbox')).toHaveValue(saved.body)
  client.setQueryData(directDraftKey(1, 12), { ...saved, body: 'Other session', revision: 4 })
  switchTo(1, 12)
  expect(await screen.findByRole('textbox')).toHaveValue(text)
  expect(warn()).toBe(true)
  await userEvent.click(screen.getByRole('button', { name: 'Retry save' }))
  expect(save).toHaveBeenLastCalledWith(12, 1, expect.objectContaining({ id: 42, revision: 3 }), { body: text, book_ids: [] })
  await waitFor(() => expect(warn()).toBe(false))
  expect(screen.getByRole('textbox')).toHaveValue(text)
  client.clear()
})

it('protects the debounce and in-flight save across a switch and clears pending changes at sign-out', async () => {
  let finish!: (draft: ChatDraft) => void
  const save = vi.spyOn(directApi, 'save').mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const { client, switchTo } = mount()
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: text } })
  expect(warn()).toBe(true)
  switchTo(1, 13)
  await waitFor(() => expect(save).toHaveBeenCalledOnce())
  expect(warn()).toBe(true)
  switchTo(1, 12)
  expect(await screen.findByRole('textbox')).toHaveValue(text)
  switchTo(1, 13)
  await act(async () => { finish({ ...saved, body: text, revision: 4 }) })
  expect(warn()).toBe(false)
  expect(save).toHaveBeenCalledOnce()
  switchTo(1, 12)
  expect(await screen.findByRole('textbox')).toHaveValue(text)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Private changes' } })
  expect(warn()).toBe(true)
  client.clear()
  switchTo(2, 13)
  expect(warn()).toBe(false)
  switchTo(1, 12)
  expect(await screen.findByRole('textbox')).toHaveValue(saved.body)
  expect(save).toHaveBeenCalledOnce()
  client.clear()
})
