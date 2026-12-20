/**
 * GatewayConnectDialog tests — QR image render, delayed startup polling,
 * reopen freshness under production staleTime, unavailable/error feedback,
 * and connected auto-close.
 */
import { act, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string) => k,
    i18n: { language: 'en' },
  }),
}))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/api', () => ({
  api: {
    gatewayQr: vi.fn().mockResolvedValue({ qr: 'data:image/png;base64,AAAA' }),
  },
  request: vi.fn(),
}))

import { api, request } from '../../lib/api'
import { GatewayConnectDialog } from './GatewayConnectDialog'

const PROD_STALE_TIME = 60_000

function makeQueryClient(staleTime = 0): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } })
}

function renderDialog(
  open = true,
  opts?: { qc?: QueryClient; onOpenChange?: (next: boolean) => void },
): { qc: QueryClient; rerenderDialog: (nextOpen: boolean) => void } {
  const qc = opts?.qc ?? makeQueryClient()
  const onOpenChange = opts?.onOpenChange ?? (() => undefined)
  const { rerender } = render(
    <QueryClientProvider client={qc}>
      <GatewayConnectDialog open={open} onOpenChange={onOpenChange} />
    </QueryClientProvider>,
  )
  return {
    qc,
    rerenderDialog: (nextOpen: boolean) =>
      rerender(
        <QueryClientProvider client={qc}>
          <GatewayConnectDialog open={nextOpen} onOpenChange={onOpenChange} />
        </QueryClientProvider>,
      ),
  }
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.gatewayQr).mockResolvedValue({ qr: 'data:image/png;base64,AAAA' })
  vi.mocked(request).mockResolvedValue({ state: 'disconnected' })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GatewayConnectDialog', () => {
  it('shows a ready QR and the pairing instructions', async () => {
    renderDialog()
    const img = await screen.findByRole('img', { name: /qr/i })
    expect(img).toHaveAttribute('src', 'data:image/png;base64,AAAA')
    expect(screen.getByText('sendToGroup.qr.dialogTitle')).toBeInTheDocument()
    expect(screen.getByText('sendToGroup.qr.step1')).toBeInTheDocument()
    expect(screen.getByText('sendToGroup.qr.step2')).toBeInTheDocument()
    expect(screen.getByText('sendToGroup.qr.step3')).toBeInTheDocument()
  })

  it('prefixes a bare base64 QR payload with a PNG data-url', async () => {
    vi.mocked(api.gatewayQr).mockResolvedValue({ qr: 'BBBB' })
    renderDialog()
    const img = await screen.findByRole('img', { name: /qr/i })
    expect(img).toHaveAttribute('src', 'data:image/png;base64,BBBB')
  })

  it('treats initial null QR as startup waiting, polls ~2s until ready, then slows down', async () => {
    vi.useFakeTimers()
    vi.mocked(api.gatewayQr)
      .mockResolvedValueOnce({ qr: null })
      .mockResolvedValueOnce({ qr: 'data:image/png;base64,READY' })
      .mockResolvedValue({ qr: 'data:image/png;base64,READY2' })

    renderDialog()
    await flushMicrotasks()

    // First response was { qr: null }: show waiting, NOT qrError.
    expect(api.gatewayQr).toHaveBeenCalledTimes(1)
    expect(screen.getByText('sendToGroup.qr.waiting')).toBeInTheDocument()
    expect(screen.queryByText('sendToGroup.qr.qrError')).not.toBeInTheDocument()

    // Advance 2s: second poll runs and displays the QR image.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(api.gatewayQr).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('img', { name: /qr/i })).toHaveAttribute(
      'src',
      'data:image/png;base64,READY',
    )

    // Once displayed, polling slows to 20s (no 3rd poll within another 5s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(api.gatewayQr).toHaveBeenCalledTimes(2)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    expect(api.gatewayQr).toHaveBeenCalledTimes(3)
  })

  it('still picks up a QR promptly after an extended startup', async () => {
    vi.useFakeTimers()
    vi.mocked(api.gatewayQr).mockResolvedValue({ qr: null })

    renderDialog()
    await flushMicrotasks()
    expect(api.gatewayQr).toHaveBeenCalledTimes(1)
    expect(screen.getByText('sendToGroup.qr.waiting')).toBeInTheDocument()

    // 5 more polls @ 2s = 6 total null responses -> transitions to qrError.
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
    }
    expect(api.gatewayQr).toHaveBeenCalledTimes(6)
    expect(screen.getByText('sendToGroup.qr.qrError')).toBeInTheDocument()

    // A slow startup must not force the operator to wait a full QR rotation.
    vi.mocked(api.gatewayQr).mockResolvedValue({ qr: 'data:image/png;base64,LATE' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(screen.getByRole('img', { name: /qr/i })).toHaveAttribute('src', 'data:image/png;base64,LATE')
  })

  it('shows qrError immediately on request failure and slows polling', async () => {
    vi.useFakeTimers()
    vi.mocked(api.gatewayQr).mockRejectedValue(new Error('500'))

    renderDialog()
    await flushMicrotasks()

    expect(api.gatewayQr).toHaveBeenCalledTimes(1)
    expect(screen.getByText('sendToGroup.qr.qrError')).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000)
    })
    expect(api.gatewayQr).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['disabled', 'sendToGroup.gatewayDisabled'],
    ['unreachable', 'sendToGroup.gatewayUnreachable'],
  ] as const)(
    'shows unavailable feedback and slows QR polling when gateway is %s',
    async (state, expectedKey) => {
      vi.useFakeTimers()
      vi.mocked(request).mockResolvedValue({ state })
      vi.mocked(api.gatewayQr).mockResolvedValue({ qr: null })

      renderDialog()
      await flushMicrotasks()

      expect(screen.getByText(expectedKey)).toBeInTheDocument()
      expect(api.gatewayQr).toHaveBeenCalledTimes(1)

      // No fast 2s QR polls while unavailable.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000)
      })
      expect(api.gatewayQr).toHaveBeenCalledTimes(1)
    },
  )

  it('displays a fresh QR even while the last status check says unreachable', async () => {
    vi.mocked(request).mockResolvedValue({ state: 'unreachable' })
    renderDialog()
    expect(await screen.findByRole('img', { name: /qr/i })).toHaveAttribute('src', 'data:image/png;base64,AAAA')
  })

  it('fetches fresh QR immediately on reopen under production staleTime without flashing stale QR', async () => {
    const qc = makeQueryClient(PROD_STALE_TIME)
    let resolveSecond!: (value: { qr: string | null }) => void
    vi.mocked(api.gatewayQr)
      .mockResolvedValueOnce({ qr: 'data:image/png;base64,OLD_QR' })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve
          }),
      )

    const { rerenderDialog } = renderDialog(true, { qc })
    expect(await screen.findByRole('img', { name: /qr/i })).toHaveAttribute(
      'src',
      'data:image/png;base64,OLD_QR',
    )
    expect(api.gatewayQr).toHaveBeenCalledTimes(1)

    // Close and immediately reopen within the 60s global staleTime.
    rerenderDialog(false)
    rerenderDialog(true)

    // Must fetch fresh immediately and must NOT display OLD_QR while pending.
    expect(api.gatewayQr).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('img', { name: /qr/i })).not.toBeInTheDocument()
    expect(screen.getByText('sendToGroup.qr.waiting')).toBeInTheDocument()

    // Once the fresh request resolves, render the new QR.
    await act(async () => {
      resolveSecond({ qr: 'data:image/png;base64,NEW_QR' })
      await Promise.resolve()
    })
    expect(await screen.findByRole('img', { name: /qr/i })).toHaveAttribute(
      'src',
      'data:image/png;base64,NEW_QR',
    )
  })

  it('hides pre-seeded cached QR under production staleTime until fresh fetch resolves', async () => {
    const qc = makeQueryClient(PROD_STALE_TIME)
    qc.setQueryData(['gateway-qr'], { qr: 'data:image/png;base64,STALE_SEEDED' })
    let resolveFresh!: (value: { qr: string | null }) => void
    vi.mocked(api.gatewayQr).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFresh = resolve
        }),
    )

    renderDialog(true, { qc })
    expect(api.gatewayQr).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('img', { name: /qr/i })).not.toBeInTheDocument()
    expect(screen.getByText('sendToGroup.qr.waiting')).toBeInTheDocument()

    await act(async () => {
      resolveFresh({ qr: 'data:image/png;base64,FRESH_QR' })
      await Promise.resolve()
    })
    expect(await screen.findByRole('img', { name: /qr/i })).toHaveAttribute(
      'src',
      'data:image/png;base64,FRESH_QR',
    )
  })

  it('does not poll when closed', async () => {
    vi.useFakeTimers()
    vi.mocked(api.gatewayQr).mockResolvedValue({ qr: null })

    const { rerenderDialog } = renderDialog(false)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(api.gatewayQr).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()

    rerenderDialog(true)
    await flushMicrotasks()
    expect(api.gatewayQr).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(1)

    rerenderDialog(false)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000)
    })
    expect(api.gatewayQr).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('ignores a cached connection and closes only after a live poll detects pairing', async () => {
    vi.useFakeTimers()
    const onOpenChange = vi.fn()
    const qc = makeQueryClient(PROD_STALE_TIME)
    qc.setQueryData(['gateway-status'], { state: 'connected' })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
    vi.mocked(request)
      .mockResolvedValueOnce({ state: 'disconnected' })
      .mockResolvedValue({ state: 'connected' })

    renderDialog(true, { qc, onOpenChange })
    await flushMicrotasks()

    expect(screen.getByRole('img', { name: /qr/i })).toBeInTheDocument()
    expect(screen.queryByText('sendToGroup.qr.connected')).not.toBeInTheDocument()

    await act(async () => {
      // Advance through the status poll and React Query's notification tick.
      await vi.advanceTimersByTimeAsync(3_001)
    })

    expect(screen.getByText('sendToGroup.qr.connected')).toBeInTheDocument()
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['announce-groups'] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['gateway-status'] })
    expect(onOpenChange).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200)
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
