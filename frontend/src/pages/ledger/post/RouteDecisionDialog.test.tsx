import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RouteDecisionDialog } from './RouteDecisionDialog'

vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 2 } }) }))

afterEach(() => vi.restoreAllMocks())

describe('metadata-only emergency recall', () => {
  it('requires a reason and does not submit the surrounding correspondence form', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    const onParentSubmit = vi.fn()
    const onClose = vi.fn()
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <form onSubmit={onParentSubmit}>
          <RouteDecisionDialog
            id={14}
            revision={7}
            currentRevision={7}
            action="emergency_recall"
            onClose={onClose}
            onChange={() => {}}
          />
        </form>
      </QueryClientProvider>,
    )
    const dialog = within(screen.getByRole('dialog'))
    const reason = dialog.getByRole('textbox')
    const submit = dialog.getByRole('button', { name: /emergency.recall/i })
    fireEvent.change(reason, { target: { value: '   ' } })
    expect(submit).toBeDisabled()
    expect(request).not.toHaveBeenCalled()

    fireEvent.change(reason, { target: { value: 'The designated holder has left.' } })
    fireEvent.click(submit)

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(request).toHaveBeenCalledOnce()
    expect(onParentSubmit).not.toHaveBeenCalled()
  })
})
