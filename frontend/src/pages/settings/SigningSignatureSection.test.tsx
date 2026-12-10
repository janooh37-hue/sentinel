import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/globalRefresh', () => ({ invalidateSignatures: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: {
    uploadMySignature: vi.fn(),
    deleteMySignature: vi.fn(),
    previewSignature: vi.fn(),
  },
  apiErrorMessage: (e: unknown) => String(e),
}))

const mockRefetch = vi.fn(async () => undefined)
vi.mock('@/lib/authContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/authContext')>()
  return {
    ...actual,
    useAuth: () => ({
      user: { id: 1, employee_id: 'G0001', has_signature: false },
      refetch: mockRefetch,
    }),
  }
})

vi.mock('@/components/signature/ScanSignatureDialog', () => ({
  ScanSignatureDialog: ({
    open,
    onUse,
  }: {
    open: boolean
    onUse: (dataUrl: string) => void
  }) =>
    open ? (
      <div role="dialog" data-testid="mock-scan-dialog">
        <button
          type="button"
          onClick={() =>
            onUse(
              'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            )
          }
        >
          Confirm mock scan
        </button>
      </div>
    ) : null,
}))

import { api } from '@/lib/api'

import { SigningSignatureSection } from './SigningSignatureSection'

describe('SigningSignatureSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.uploadMySignature).mockResolvedValue(undefined as never)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        blob: async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
      })),
    )
  })

  it('offers Scan or upload and uploads the scanned signature via api.uploadMySignature', async () => {
    const user = userEvent.setup()
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    render(
      <QueryClientProvider client={qc}>
        <SigningSignatureSection />
      </QueryClientProvider>,
    )

    await user.click(screen.getByRole('button', { name: /scan or upload/i }))
    expect(screen.getByTestId('mock-scan-dialog')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Confirm mock scan' }))

    await waitFor(() => {
      expect(api.uploadMySignature).toHaveBeenCalledTimes(1)
    })
    expect(mockRefetch).toHaveBeenCalledTimes(1)
  })
})
