import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { AppLockContext } from '@/lib/appLockContext'
import { feedbackApi } from '@/lib/feedback'
import { useFeedbackSeen } from './useFeedbackSeen'

function Thread({ version }: { version: number }) {
  useFeedbackSeen('inbox', { id: 17, unread: true, version })
  return null
}

afterEach(() => { vi.restoreAllMocks() })

it('leaves background updates unread until the latest version is displayed unlocked', async () => {
  const seen = vi.spyOn(feedbackApi, 'seen').mockResolvedValue(undefined)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  const client = new QueryClient()
  const tree = (locked: boolean, version: number) => (
    <QueryClientProvider client={client}>
      <AppLockContext.Provider value={locked}><Thread version={version} /></AppLockContext.Provider>
    </QueryClientProvider>
  )
  const view = render(tree(false, 1))
  await new Promise(requestAnimationFrame)
  expect(seen).not.toHaveBeenCalled()
  view.rerender(tree(true, 2))
  visibility.mockReturnValue('visible')
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  await new Promise(requestAnimationFrame)
  expect(seen).not.toHaveBeenCalled()
  view.rerender(tree(false, 3))
  await waitFor(() => expect(seen).toHaveBeenCalledWith('inbox', 17, 3))
  expect(seen).toHaveBeenCalledTimes(1)
})
