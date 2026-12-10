import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/globalRefresh', () => ({ invalidateSignatures: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: {
    uploadMySignature: vi.fn(),
    deleteMySignature: vi.fn(),
    previewSignature: vi.fn(),
  },
  apiErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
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

import { api } from '@/lib/api'
import * as signatureScan from '@/components/signature/signatureScan'
import { createImageData } from '@/components/signature/signatureScan'
import { toast } from '@/lib/toast'

import { SigningSignatureSection } from './SigningSignatureSection'

function makeSyntheticPage(): ImageData {
  const img = createImageData(240, 140)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    d[i] = 248
    d[i + 1] = 248
    d[i + 2] = 248
    d[i + 3] = 255
  }
  for (let y = 60; y < 74; y += 1) {
    for (let x = 50; x < 190; x += 1) {
      const idx = (y * 240 + x) * 4
      d[idx] = 16
      d[idx + 1] = 36
      d[idx + 2] = 135
      d[idx + 3] = 255
    }
  }
  return img
}

const SAMPLE_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

describe('SigningSignatureSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      putImageData: vi.fn(),
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(SAMPLE_PNG)
    vi.spyOn(signatureScan, 'loadScanSource').mockResolvedValue({
      kind: 'image',
      pageCount: 1,
      renderPage: async () => makeSyntheticPage(),
      dispose: vi.fn(),
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        blob: async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
      })),
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function openToPreview(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(screen.getByRole('button', { name: /scan or upload/i }))
    const fileInput = await screen.findByTestId('scan-file-input')
    fireEvent.change(fileInput, {
      target: {
        files: [new File([new Uint8Array([137, 80, 78, 71])], 'sig.png', { type: 'image/png' })],
      },
    })
    await screen.findByTestId('scan-crop-box')
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('button', { name: 'Use signature' })
  }

  it('keeps the scan dialog open on upload failure and closes it once retry succeeds', async () => {
    const user = userEvent.setup()
    vi.mocked(api.uploadMySignature)
      .mockRejectedValueOnce(new Error('Upload failed'))
      .mockResolvedValueOnce(undefined as never)

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <SigningSignatureSection />
      </QueryClientProvider>,
    )

    await openToPreview(user)

    // First attempt fails -> toast shown, dialog stays open on Preview with inline error
    await user.click(screen.getByRole('button', { name: 'Use signature' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not save signature/i)
    expect(toast.error).toHaveBeenCalledWith('Upload failed')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Use signature' })).toBeEnabled()

    // Retry succeeds -> dialog closes and auth user refetches
    await user.click(screen.getByRole('button', { name: 'Use signature' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    expect(api.uploadMySignature).toHaveBeenCalledTimes(2)
    expect(mockRefetch).toHaveBeenCalledTimes(1)
  })
})
