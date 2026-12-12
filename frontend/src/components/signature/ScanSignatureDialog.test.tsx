import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@/lib/toast'

import { DEFAULT_FIT_PADDING_PX, getImageDisplayBox } from './cropViewport'
import { ScanSignatureDialog } from './ScanSignatureDialog'
import { SignatureDrawPanel } from './SignatureDrawPanel'
import * as signatureScan from './signatureScan'
import { createImageData, ScanSourceError } from './signatureScan'

vi.mock('@/lib/toast', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    loading: vi.fn(),
    info: vi.fn(),
  },
}))

const mockIsMobile = vi.fn(() => false)
vi.mock('@/lib/useIsMobile', () => ({
  useIsMobile: () => mockIsMobile(),
}))

/** Build a synthetic white page with a dark-blue horizontal ink stroke. */
function makeSyntheticSignaturePage(
  width = 240,
  height = 140,
  stroke: { x0: number; x1: number; y0: number; y1: number } = {
    x0: 50,
    x1: 190,
    y0: 62,
    y1: 74,
  },
): ImageData {
  const img = createImageData(width, height)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    d[i] = 248
    d[i + 1] = 248
    d[i + 2] = 248
    d[i + 3] = 255
  }
  for (let y = stroke.y0; y < stroke.y1; y += 1) {
    for (let x = stroke.x0; x < stroke.x1; x += 1) {
      const idx = (y * width + x) * 4
      d[idx] = 18
      d[idx + 1] = 40
      d[idx + 2] = 140
      d[idx + 3] = 255
    }
  }
  return img
}

const SAMPLE_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

describe('ScanSignatureDialog', () => {
  beforeEach(() => {
    mockIsMobile.mockReturnValue(false)
    vi.clearAllMocks()

    // jsdom lacks native canvas 2D rendering; stub only the canvas draw/export
    // bridge so suggestCrop and extractSignature run for real.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      putImageData: vi.fn(),
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(SAMPLE_PNG_DATA_URL)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('walks through Choose -> Crop -> Preview and calls onUse with a PNG data URL', async () => {
    const user = userEvent.setup()
    const onUse = vi.fn()
    const onOpenChange = vi.fn()
    const dispose = vi.fn()

    vi.spyOn(signatureScan, 'loadScanSource').mockResolvedValue({
      kind: 'image',
      pageCount: 1,
      renderPage: async () => makeSyntheticSignaturePage(),
      dispose,
    })

    render(
      <ScanSignatureDialog open onOpenChange={onOpenChange} onUse={onUse} />,
    )

    // Step 1: Choose
    const fileInput = screen.getByTestId('scan-file-input') as HTMLInputElement
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'scan.png', { type: 'image/png' })
    fireEvent.change(fileInput, { target: { files: [file] } })

    // Step 2: Crop stage appears with physical LTR wrapper and handles
    const cropBox = await screen.findByTestId('scan-crop-box')
    expect(cropBox).toBeInTheDocument()
    expect(screen.getByTestId('crop-handle-nw')).toBeInTheDocument()
    expect(screen.getByTestId('crop-handle-se')).toBeInTheDocument()
    expect(screen.getByTestId('scan-crop-stage')).toHaveAttribute('dir', 'ltr')

    // Move to Step 3: Preview
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    const useBtn = await screen.findByRole('button', { name: 'Use signature' })
    expect(useBtn).toBeEnabled()
    expect(screen.getAllByAltText('Cleaned signature preview')).toHaveLength(2)

    // Confirm -> onUse receives PNG data URL and dialog closes
    await user.click(useBtn)
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })
    expect(onUse).toHaveBeenCalledTimes(1)
    expect(onUse.mock.calls[0]?.[0]).toMatch(/^data:image\/png;base64,/)
  })

  it('keeps the dialog open on Preview with an inline error when onUse rejects, then closes on retry', async () => {
    const user = userEvent.setup()
    let rejectFirst!: (err: Error) => void
    let resolveSecond!: () => void
    const onUse = vi
      .fn<(url: string) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectFirst = rej
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            resolveSecond = res
          }),
      )
    const onOpenChange = vi.fn()

    vi.spyOn(signatureScan, 'loadScanSource').mockResolvedValue({
      kind: 'image',
      pageCount: 1,
      renderPage: async () => makeSyntheticSignaturePage(),
      dispose: vi.fn(),
    })

    render(<ScanSignatureDialog open onOpenChange={onOpenChange} onUse={onUse} />)

    const fileInput = screen.getByTestId('scan-file-input') as HTMLInputElement
    fireEvent.change(fileInput, {
      target: {
        files: [new File([new Uint8Array([137, 80, 78, 71])], 'scan.png', { type: 'image/png' })],
      },
    })
    await screen.findByTestId('scan-crop-box')
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    const useBtn = await screen.findByRole('button', { name: 'Use signature' })

    // First click: enters saving state (buttons disabled)
    await user.click(useBtn)
    expect(screen.getByRole('button', { name: 'Saving signature…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Back to crop' })).toBeDisabled()

    // Reject upload -> stays on Preview with error alert and Use re-enabled
    await act(async () => {
      rejectFirst(new Error('Network error'))
    })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/could not save signature/i)
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    const retryBtn = screen.getByRole('button', { name: 'Use signature' })
    expect(retryBtn).toBeEnabled()
    expect(screen.getAllByAltText('Cleaned signature preview')).toHaveLength(2)

    // Second click resolves -> closes dialog
    await user.click(retryBtn)
    await act(async () => {
      resolveSecond()
    })
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })
    expect(onUse).toHaveBeenCalledTimes(2)
  })

  it('cancels pending strength debounce on Back to crop so Preview does not reopen', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(signatureScan, 'loadScanSource').mockResolvedValue({
        kind: 'image',
        pageCount: 1,
        renderPage: async () => makeSyntheticSignaturePage(),
        dispose: vi.fn(),
      })

      render(<ScanSignatureDialog open onOpenChange={vi.fn()} onUse={vi.fn()} />)

      const fileInput = screen.getByTestId('scan-file-input') as HTMLInputElement
      fireEvent.change(fileInput, {
        target: {
          files: [new File([new Uint8Array([137, 80, 78, 71])], 'scan.png', { type: 'image/png' })],
        },
      })
      await act(async () => {
        await vi.runAllTimersAsync()
      })
      expect(screen.getByTestId('scan-crop-box')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      await act(async () => {
        await vi.runAllTimersAsync()
      })
      expect(screen.getByRole('button', { name: 'Use signature' })).toBeEnabled()

      // Change strength, then click Back to crop before the 80ms debounce fires
      const slider = screen.getByRole('slider', { name: 'Ink strength' })
      fireEvent.change(slider, { target: { value: '80' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20)
      })
      fireEvent.click(screen.getByRole('button', { name: 'Back to crop' }))
      expect(screen.getByTestId('scan-crop-box')).toBeInTheDocument()

      // Advance well past debounce + nextTick: must stay on Crop, not reopen Preview
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      expect(screen.getByTestId('scan-crop-box')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Use signature' })).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('disables Use signature while strength recompute is stale and confirms the new image after recompute', async () => {
    vi.useFakeTimers()
    try {
      const OLD_URL = 'data:image/png;base64,OLDIMAGE=='
      const NEW_URL = 'data:image/png;base64,NEWIMAGE=='
      const toDataUrlSpy = vi
        .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
        .mockReturnValue(OLD_URL)
      const onUse = vi.fn()

      vi.spyOn(signatureScan, 'loadScanSource').mockResolvedValue({
        kind: 'image',
        pageCount: 1,
        renderPage: async () => makeSyntheticSignaturePage(),
        dispose: vi.fn(),
      })

      render(<ScanSignatureDialog open onOpenChange={vi.fn()} onUse={onUse} />)

      const fileInput = screen.getByTestId('scan-file-input') as HTMLInputElement
      fireEvent.change(fileInput, {
        target: {
          files: [new File([new Uint8Array([137, 80, 78, 71])], 'scan.png', { type: 'image/png' })],
        },
      })
      await act(async () => {
        await vi.runAllTimersAsync()
      })

      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      await act(async () => {
        await vi.runAllTimersAsync()
      })

      const useBtn = screen.getByRole('button', { name: 'Use signature' })
      expect(useBtn).toBeEnabled()

      // Change strength: preview becomes stale immediately and Use is disabled
      toDataUrlSpy.mockReturnValue(NEW_URL)
      const slider = screen.getByRole('slider', { name: 'Ink strength' })
      fireEvent.change(slider, { target: { value: '75' } })
      expect(screen.getByRole('button', { name: 'Use signature' })).toBeDisabled()

      // After debounce + recompute complete, Use re-enables and emits NEW_URL
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120)
      })
      const refreshedUseBtn = screen.getByRole('button', { name: 'Use signature' })
      expect(refreshedUseBtn).toBeEnabled()

      fireEvent.click(refreshedUseBtn)
      await act(async () => {
        await Promise.resolve()
      })
      expect(onUse).toHaveBeenCalledTimes(1)
      expect(onUse).toHaveBeenCalledWith(NEW_URL)
    } finally {
      vi.useRealTimers()
    }
  })

  it('auto-zooms onto a small signature, updates zoom via toolbar buttons, and Fit resets to 100%', async () => {
    const user = userEvent.setup()
    // Synthetic A4-like page (800x1100) with a compact signature in the middle.
    const a4Page = makeSyntheticSignaturePage(800, 1100, {
      x0: 300,
      x1: 500,
      y0: 520,
      y1: 560,
    })

    vi.spyOn(signatureScan, 'loadScanSource').mockResolvedValue({
      kind: 'image',
      pageCount: 1,
      renderPage: async () => a4Page,
      dispose: vi.fn(),
    })

    render(<ScanSignatureDialog open onOpenChange={vi.fn()} onUse={vi.fn()} />)

    const fileInput = screen.getByTestId('scan-file-input') as HTMLInputElement
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'a4.png', { type: 'image/png' })
    fireEvent.change(fileInput, { target: { files: [file] } })

    await screen.findByTestId('scan-crop-box')

    // Auto-zoomed well past 100% onto the signature
    const zoomLabel = screen.getByTestId('scan-zoom-level')
    const initialPct = parseInt(zoomLabel.textContent ?? '0', 10)
    expect(initialPct).toBeGreaterThan(100)

    // Fit resets back to 100%
    await user.click(screen.getByRole('button', { name: 'Fit page' }))
    expect(zoomLabel).toHaveTextContent('100%')
    expect(screen.getByRole('button', { name: 'Zoom out' })).toBeDisabled()

    // Zoom in steps by x1.5 (100% -> 150% -> 225%)
    await user.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(zoomLabel).toHaveTextContent('150%')
    await user.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(zoomLabel).toHaveTextContent('225%')

    // Zoom out steps back (/1.5 -> 150%)
    await user.click(screen.getByRole('button', { name: 'Zoom out' }))
    expect(zoomLabel).toHaveTextContent('150%')
  })

  it('maps crop box drags and keyboard nudges accurately through zoom > 1 into extractSignature', async () => {
    const user = userEvent.setup()
    // 1000x800 page with a signature near the center.
    const page = makeSyntheticSignaturePage(1000, 800, {
      x0: 380,
      x1: 620,
      y0: 360,
      y1: 420,
    })

    vi.spyOn(signatureScan, 'loadScanSource').mockResolvedValue({
      kind: 'image',
      pageCount: 1,
      renderPage: async () => page,
      dispose: vi.fn(),
    })
    const extractSpy = vi.spyOn(signatureScan, 'extractSignature')

    render(<ScanSignatureDialog open onOpenChange={vi.fn()} onUse={vi.fn()} />)

    const fileInput = screen.getByTestId('scan-file-input') as HTMLInputElement
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'zoom-drag.png', {
      type: 'image/png',
    })
    fireEvent.change(fileInput, { target: { files: [file] } })

    const cropBox = await screen.findByTestId('scan-crop-box')

    // Reset to Fit (100%), then click Zoom in twice -> exact 2.25x zoom (225%)
    // with fallback stage size 600x400.
    await user.click(screen.getByRole('button', { name: 'Fit page' }))
    await user.click(screen.getByRole('button', { name: 'Zoom in' }))
    await user.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByTestId('scan-zoom-level')).toHaveTextContent('225%')

    const startX = Number(cropBox.getAttribute('data-crop-x'))
    const startY = Number(cropBox.getAttribute('data-crop-y'))
    const startW = Number(cropBox.getAttribute('data-crop-width'))
    const startH = Number(cropBox.getAttribute('data-crop-height'))

    // Compute exact expected image delta for a (45px, 30px) screen drag at zoom = 2.25.
    const box = getImageDisplayBox(
      { zoom: 2.25, panX: 0, panY: 0 },
      {
        stageWidth: 600,
        stageHeight: 400,
        imageWidth: 1000,
        imageHeight: 800,
        fitPadding: DEFAULT_FIT_PADDING_PX,
      },
    )
    const dxScreen = 45
    const dyScreen = 30
    const expectedX = Math.round(startX + dxScreen / box.scale)
    const expectedY = Math.round(startY + dyScreen / box.scale)

    // Drag the crop box by (45, 30) CSS px while zoomed in at 225%
    fireEvent.pointerDown(cropBox, { pointerId: 1, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(cropBox, { pointerId: 1, clientX: 100 + dxScreen, clientY: 100 + dyScreen })
    fireEvent.pointerUp(cropBox, { pointerId: 1, clientX: 100 + dxScreen, clientY: 100 + dyScreen })

    expect(Number(cropBox.getAttribute('data-crop-x'))).toBe(expectedX)
    expect(Number(cropBox.getAttribute('data-crop-y'))).toBe(expectedY)

    // Keyboard ArrowRight at 225% moves finer than at Fit (100%)
    const beforeKeyX = Number(cropBox.getAttribute('data-crop-x'))
    fireEvent.keyDown(cropBox, { key: 'ArrowRight' })
    const zoomedStep = Number(cropBox.getAttribute('data-crop-x')) - beforeKeyX

    await user.click(screen.getByRole('button', { name: 'Fit page' }))
    const beforeFitKeyX = Number(cropBox.getAttribute('data-crop-x'))
    fireEvent.keyDown(cropBox, { key: 'ArrowRight' })
    const fitStep = Number(cropBox.getAttribute('data-crop-x')) - beforeFitKeyX
    expect(zoomedStep).toBeGreaterThan(0)
    expect(zoomedStep).toBeLessThan(fitStep)

    // Advance to Preview and confirm extractSignature receives the exact updated image rect
    const finalX = Number(cropBox.getAttribute('data-crop-x'))
    const finalY = Number(cropBox.getAttribute('data-crop-y'))
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('button', { name: 'Use signature' })

    expect(extractSpy).toHaveBeenCalled()
    const passedCrop = extractSpy.mock.calls.at(-1)?.[1]
    expect(passedCrop).toEqual({ x: finalX, y: finalY, width: startW, height: startH })
  })

  it('shows an error and stays on Choose for unsupported file types', async () => {
    const onUse = vi.fn()
    vi.spyOn(signatureScan, 'loadScanSource').mockRejectedValue(
      new ScanSourceError('UNSUPPORTED_TYPE'),
    )

    render(
      <ScanSignatureDialog open onOpenChange={vi.fn()} onUse={onUse} />,
    )

    const fileInput = screen.getByTestId('scan-file-input') as HTMLInputElement
    const heic = new File([new Uint8Array([0, 0, 0])], 'phone.heic', { type: 'image/heic' })
    fireEvent.change(fileInput, { target: { files: [heic] } })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/unsupported file format/i)
    expect(toast.error).toHaveBeenCalledTimes(1)
    // Stays on Choose step
    expect(screen.getByTestId('scan-file-input')).toBeInTheDocument()
    expect(screen.queryByTestId('scan-crop-box')).not.toBeInTheDocument()
    expect(onUse).not.toHaveBeenCalled()
  })

  it('shows a page picker for multi-page PDFs and renders the selected page', async () => {
    const user = userEvent.setup()
    const renderPage = vi.fn(async () => makeSyntheticSignaturePage())

    vi.spyOn(signatureScan, 'loadScanSource').mockResolvedValue({
      kind: 'pdf',
      pageCount: 3,
      renderPage,
      dispose: vi.fn(),
    })

    render(
      <ScanSignatureDialog open onOpenChange={vi.fn()} onUse={vi.fn()} />,
    )

    const fileInput = screen.getByTestId('scan-file-input') as HTMLInputElement
    const pdf = new File([new Uint8Array([37, 80, 68, 70])], 'scan.pdf', {
      type: 'application/pdf',
    })
    fireEvent.change(fileInput, { target: { files: [pdf] } })

    expect(await screen.findByText('Page 1 of 3')).toBeInTheDocument()
    expect(renderPage).toHaveBeenCalledWith(1)

    await user.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => {
      expect(screen.getByText('Page 2 of 3')).toBeInTheDocument()
    })
    expect(renderPage).toHaveBeenCalledWith(2)
  })

  it('shows a camera Take photo button on mobile', () => {
    mockIsMobile.mockReturnValue(true)

    render(
      <ScanSignatureDialog open onOpenChange={vi.fn()} onUse={vi.fn()} />,
    )

    expect(screen.getByRole('button', { name: 'Take photo' })).toBeInTheDocument()
    const camInput = screen.getByTestId('scan-camera-input') as HTMLInputElement
    expect(camInput).toHaveAttribute('capture', 'environment')
  })

  it('replaces raw upload in SignatureDrawPanel with the scan dialog', async () => {
    const user = userEvent.setup()
    const onUse = vi.fn()

    render(<SignatureDrawPanel onUse={onUse} />)

    // Dead raw-upload input is gone
    expect(screen.queryByTestId('sig-upload-input')).not.toBeInTheDocument()

    // Clicking "Scan or upload…" opens the scan dialog
    await user.click(screen.getByRole('button', { name: /scan or upload/i }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByTestId('scan-file-input')).toBeInTheDocument()
  })
})
