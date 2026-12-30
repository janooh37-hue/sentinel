import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { api, ApiError } from '@/lib/api'
import { RosterSuggestions } from './RosterTools'

it('keeps suggested wording through a failed refresh, and drops it with the right to see permits', async () => {
  const none = { nationality: [], make_model: [], colour: [], plate_category: [] }
  const read = vi.spyOn(api, 'permitSuggestions').mockResolvedValueOnce({ ...none, role: ['Welder'] })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const { container } = render(
    <QueryClientProvider client={qc}>
      <RosterSuggestions id="s" fields={['role']} />
    </QueryClientProvider>,
  )
  const offered = (): string[] => [...container.querySelectorAll('option')].map((option) => option.value)
  await waitFor(() => expect(offered()).toEqual(['Welder']))
  read.mockRejectedValueOnce(new ApiError(503, 'DOWN', 'Down'))
  await act(() => qc.refetchQueries())
  expect(offered()).toEqual(['Welder'])
  read.mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', 'No'))
  await act(() => qc.refetchQueries())
  await waitFor(() => expect(offered()).toEqual([]))
})
