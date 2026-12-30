import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { authUsersQuery } from '@/lib/accessQueries'
import { api, ApiError, type AdminUserRead } from '@/lib/api'
import { createQueryCache } from '@/lib/deviceCache'
import { useKeptRead } from '@/lib/keptRead'

function Editor(): React.JSX.Element {
  const { data, failed, refused, refreshFailed } = useKeptRead(authUsersQuery)
  return <p>{data?.map((user) => user.email).join() ?? 'nothing'} {JSON.stringify({ failed, refused, refreshFailed })}</p>
}

/** Another screen on the same accounts, such as the count in the account menu. */
function Badge(): React.JSX.Element {
  return <b>{useQuery(authUsersQuery).data?.length ?? 'none'}</b>
}

function setup() {
  const client = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
  const read = vi.spyOn(api, 'listAuthUsers').mockResolvedValue([{ id: 1, email: 'a@x.ae' } as AdminUserRead])
  const tree = (screens: React.ReactNode) => <QueryClientProvider client={client}>{screens}</QueryClientProvider>
  const view = render(tree(<Editor />))
  return {
    error: () => client.getQueryState(authUsersQuery.queryKey)?.error,
    show: (screens: React.ReactNode) => view.rerender(tree(screens)),
    answer: (status: number) => {
      read.mockRejectedValue(new ApiError(status, 'x', 'x'))
      return act(() => client.invalidateQueries({ queryKey: authUsersQuery.queryKey }))
    },
  }
}

it('keeps the last loaded data through an outage', async () => {
  const { answer, show } = setup()
  await screen.findByText(/a@x.ae/)
  await answer(503)
  expect(await screen.findByText('a@x.ae {"failed":false,"refused":false,"refreshFailed":true}')).toBeVisible()
  show(null)
  show(<Editor />)
  expect(screen.getByText(/a@x.ae/)).toBeVisible()
})

it.each([401, 403, 404])('never shows data again after a %s, not even opened anew in an outage', async (status) => {
  const { answer, show, error } = setup()
  await screen.findByText(/a@x.ae/)
  await answer(status)
  expect(await screen.findByText('nothing {"failed":true,"refused":true,"refreshFailed":false}')).toBeVisible()
  show(null)
  await answer(503)
  show(<Editor />)
  await waitFor(() => expect(error()).toMatchObject({ status: 503 }))
  expect(await screen.findByText(/"failed":true/)).toBeVisible()
  expect(screen.queryByText(/a@x.ae/)).not.toBeInTheDocument()
})

it('forgets it too when the refusal reached another screen first', async () => {
  const { answer, show, error } = setup()
  await screen.findByText(/a@x.ae/)
  show(<Badge />)
  await answer(403)
  await answer(503)
  show(<Editor />)
  await waitFor(() => expect(error()).toMatchObject({ status: 503 }))
  expect(await screen.findByText(/"failed":true/)).toBeVisible()
  expect(screen.queryByText(/a@x.ae/)).not.toBeInTheDocument()
})
