import type { MouseEvent } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { toastFn, toastLoading, toastError, toastDismiss, getCachedPdfBlobMock } = vi.hoisted(() => ({
  toastFn: vi.fn(),
  toastLoading: vi.fn(() => 'loading-id'),
  toastError: vi.fn(),
  toastDismiss: vi.fn(),
  getCachedPdfBlobMock: vi.fn<(url: string) => Blob | undefined>(() => undefined),
}))

vi.mock('@/lib/toast', () => ({
  toast: Object.assign(toastFn, {
    loading: toastLoading,
    error: toastError,
    dismiss: toastDismiss,
  }),
}))

vi.mock('@/lib/pdfDocCache', () => ({
  getCachedPdfBlob: getCachedPdfBlobMock,
}))

import i18n from '@/lib/i18n'
import {
  downloadOrShareUrl,
  filenameFromContentDisposition,
  interceptPwaFileClick,
  isIosStandalonePwa,
  sanitizeShareFilename,
  saveOrShareBlob,
} from './pwaFileTransfer'

function setEnvironment({
  ua,
  platform = '',
  maxTouchPoints = 0,
  standalone = false,
  displayModeStandalone = false,
}: {
  ua: string
  platform?: string
  maxTouchPoints?: number
  standalone?: boolean
  displayModeStandalone?: boolean
}): void {
  Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true })
  Object.defineProperty(navigator, 'platform', { value: platform, configurable: true })
  Object.defineProperty(navigator, 'maxTouchPoints', { value: maxTouchPoints, configurable: true })
  Object.defineProperty(navigator, 'standalone', { value: standalone, configurable: true })
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: displayModeStandalone && query === '(display-mode: standalone)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as MediaQueryList,
  )
}

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

describe('pwaFileTransfer', () => {
  beforeEach(async () => {
    vi.restoreAllMocks()
    toastFn.mockClear()
    toastLoading.mockClear()
    toastError.mockClear()
    toastDismiss.mockClear()
    getCachedPdfBlobMock.mockReset()
    getCachedPdfBlobMock.mockReturnValue(undefined)
    await i18n.changeLanguage('en')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('detects iOS standalone PWA and ignores regular Safari and desktop', () => {
    setEnvironment({ ua: IPHONE_UA, standalone: true })
    expect(isIosStandalonePwa()).toBe(true)

    setEnvironment({ ua: IPHONE_UA, standalone: false, displayModeStandalone: false })
    expect(isIosStandalonePwa()).toBe(false)

    setEnvironment({ ua: DESKTOP_UA, displayModeStandalone: true })
    expect(isIosStandalonePwa()).toBe(false)

    // iPadOS 13+ desktop-class UA with touch points
    setEnvironment({
      ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
      displayModeStandalone: true,
    })
    expect(isIosStandalonePwa()).toBe(true)
  })

  it('sanitizes filenames with record slashes and parses RFC 5987 Content-Disposition', () => {
    expect(sanitizeShareFilename('GB/2026/0142-signed.pdf')).toBe('GB-2026-0142-signed.pdf')
    expect(sanitizeShareFilename('  ')).toBe('document.pdf')
    expect(
      filenameFromContentDisposition("inline; filename*=UTF-8''%D9%83%D8%B4%D9%81.pdf"),
    ).toBe('كشف.pdf')
    expect(filenameFromContentDisposition('inline; filename="HR-2026-1-v1-signed.pdf"')).toBe(
      'HR-2026-1-v1-signed.pdf',
    )
  })

  it('leaves normal Safari and desktop anchor clicks untouched', () => {
    setEnvironment({ ua: IPHONE_UA, standalone: false })
    const preventDefault = vi.fn()
    const intercepted = interceptPwaFileClick(
      { preventDefault } as unknown as MouseEvent<HTMLElement>,
      '/api/v1/books/1/versions/2/signed-document',
      'HR-1-signed.pdf',
    )
    expect(intercepted).toBe(false)
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('synchronously shares cached PDF bytes on iOS standalone PWA with files-only payload', async () => {
    setEnvironment({ ua: IPHONE_UA, standalone: true })
    const cachedBlob = new Blob(['%PDF-1.7'], { type: 'application/pdf' })
    getCachedPdfBlobMock.mockReturnValue(cachedBlob)

    const share = vi.fn().mockResolvedValue(undefined)
    const canShare = vi.fn().mockReturnValue(true)
    Object.defineProperty(navigator, 'share', { value: share, configurable: true })
    Object.defineProperty(navigator, 'canShare', { value: canShare, configurable: true })

    const preventDefault = vi.fn()
    const intercepted = interceptPwaFileClick(
      { preventDefault } as unknown as MouseEvent<HTMLElement>,
      '/api/v1/books/1/versions/2/signed-document',
      'GB/2026/0142-signed.pdf',
    )

    expect(intercepted).toBe(true)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    // Must be called synchronously inside the click handler (before any microtask).
    expect(share).toHaveBeenCalledTimes(1)
    const payload = share.mock.calls[0][0] as { files: File[]; title?: string; text?: string; url?: string }
    expect(Object.keys(payload)).toEqual(['files'])
    expect(payload.files).toHaveLength(1)
    expect(payload.files[0].name).toBe('GB-2026-0142-signed.pdf')
    expect(payload.files[0].type).toBe('application/pdf')
  })

  it('fetches uncached signed PDF on iOS standalone PWA and invokes navigator.share', async () => {
    setEnvironment({ ua: IPHONE_UA, standalone: true })
    const share = vi.fn().mockResolvedValue(undefined)
    const canShare = vi.fn().mockReturnValue(true)
    Object.defineProperty(navigator, 'share', { value: share, configurable: true })
    Object.defineProperty(navigator, 'canShare', { value: canShare, configurable: true })

    const pdfBlob = new Blob(['%PDF-1.7'], { type: 'application/pdf' })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({
          'content-type': 'application/pdf',
          'content-disposition': 'inline; filename="HR-2026-9-v1-signed.pdf"',
        }),
        blob: () => Promise.resolve(pdfBlob),
      }),
    )

    downloadOrShareUrl('/api/v1/books/9/versions/1/signed-document', 'fallback.pdf')
    await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1))

    const payload = share.mock.calls[0][0] as { files: File[] }
    expect(payload.files[0].name).toBe('HR-2026-9-v1-signed.pdf')
    expect(payload.files[0].type).toBe('application/pdf')
  })

  it('offers a one-tap Share / Save toast when WebKit expires the gesture (NotAllowedError)', async () => {
    setEnvironment({ ua: IPHONE_UA, standalone: true })
    const share = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('Gesture expired', 'NotAllowedError'))
      .mockResolvedValueOnce(undefined)
    const canShare = vi.fn().mockReturnValue(true)
    Object.defineProperty(navigator, 'share', { value: share, configurable: true })
    Object.defineProperty(navigator, 'canShare', { value: canShare, configurable: true })

    saveOrShareBlob(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), 'report.pdf')
    await vi.waitFor(() => expect(toastFn).toHaveBeenCalledTimes(1))

    const [message, opts] = toastFn.mock.calls[0] as [
      string,
      { description: string; duration: number; action: { label: string; onClick: () => void } },
    ]
    expect(message).toBe('File ready to share or save')
    expect(opts.description).toBe('\u2066report.pdf\u2069')
    expect(opts.duration).toBe(Infinity)
    expect(opts.action.label).toBe('Share / Save')

    // Tapping the toast button calls navigator.share synchronously on the fresh gesture.
    opts.action.onClick()
    expect(share).toHaveBeenCalledTimes(2)

    // Arabic locale uses translated copy and keeps the filename LRI-isolated.
    toastFn.mockClear()
    share.mockRejectedValueOnce(new DOMException('Gesture expired', 'NotAllowedError'))
    await i18n.changeLanguage('ar')
    saveOrShareBlob(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), 'تقرير-2026-12-01.pdf')
    await vi.waitFor(() => expect(toastFn).toHaveBeenCalledTimes(1))
    const [arMessage, arOpts] = toastFn.mock.calls[0] as [
      string,
      { description: string; action: { label: string } },
    ]
    expect(arMessage).toBe('الملف جاهز للمشاركة أو الحفظ')
    expect(arOpts.description).toBe('\u2066تقرير-2026-12-01.pdf\u2069')
    expect(arOpts.action.label).toBe('مشاركة / حفظ')
  })

  it('ignores AbortError when the user dismisses the iOS Share Sheet', async () => {
    setEnvironment({ ua: IPHONE_UA, standalone: true })
    const share = vi.fn().mockRejectedValue(new DOMException('Cancelled', 'AbortError'))
    const canShare = vi.fn().mockReturnValue(true)
    Object.defineProperty(navigator, 'share', { value: share, configurable: true })
    Object.defineProperty(navigator, 'canShare', { value: canShare, configurable: true })

    saveOrShareBlob(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), 'signed.pdf')
    await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1))
    expect(toastFn).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('shows localized error toast without anchor/blob fallback when Web Share is unavailable on iOS standalone PWA', async () => {
    setEnvironment({ ua: IPHONE_UA, standalone: true })
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true })
    Object.defineProperty(navigator, 'canShare', { value: undefined, configurable: true })

    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock')
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    // English: saveOrShareBlob & downloadOrShareUrl in insecure HTTP context
    saveOrShareBlob(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), 'report.pdf')
    expect(toastError).toHaveBeenCalledWith('Open in Safari or use HTTPS to save or share files')

    toastError.mockClear()
    downloadOrShareUrl('/api/v1/books/1/versions/2/signed-document', 'signed.pdf')
    expect(toastError).toHaveBeenCalledWith('Open in Safari or use HTTPS to save or share files')
    expect(fetchSpy).not.toHaveBeenCalled()

    // Arabic: localized copy, still no anchor navigation or object URL
    toastError.mockClear()
    await i18n.changeLanguage('ar')
    saveOrShareBlob(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), 'تقرير.pdf')
    expect(toastError).toHaveBeenCalledWith('افتح التطبيق في Safari أو عبر HTTPS لحفظ الملفات أو مشاركتها')

    toastError.mockClear()
    downloadOrShareUrl('/api/v1/books/1/versions/2/signed-document', 'تقرير.pdf')
    expect(toastError).toHaveBeenCalledWith('افتح التطبيق في Safari أو عبر HTTPS لحفظ الملفات أو مشاركتها')

    // Also verify when navigator.canShare exists but rejects the file type
    toastError.mockClear()
    await i18n.changeLanguage('en')
    const share = vi.fn().mockResolvedValue(undefined)
    const canShare = vi.fn().mockReturnValue(false)
    Object.defineProperty(navigator, 'share', { value: share, configurable: true })
    Object.defineProperty(navigator, 'canShare', { value: canShare, configurable: true })
    getCachedPdfBlobMock.mockReturnValue(new Blob(['%PDF-1.7'], { type: 'application/pdf' }))

    downloadOrShareUrl('/api/v1/books/1/versions/2/signed-document', 'signed.pdf')
    expect(toastError).toHaveBeenCalledWith('Open in Safari or use HTTPS to save or share files')
    expect(share).not.toHaveBeenCalled()

    expect(createObjectUrlSpy).not.toHaveBeenCalled()
    expect(anchorClickSpy).not.toHaveBeenCalled()
  })

  it('shows downloadFailed toast without anchor/blob fallback when navigator.share rejects unexpectedly', async () => {
    setEnvironment({ ua: IPHONE_UA, standalone: true })
    const share = vi
      .fn()
      .mockRejectedValueOnce(new Error('Unknown failure'))
      .mockRejectedValueOnce(new DOMException('Gesture expired', 'NotAllowedError'))
      .mockRejectedValueOnce(new Error('Retry failure'))
    const canShare = vi.fn().mockReturnValue(true)
    Object.defineProperty(navigator, 'share', { value: share, configurable: true })
    Object.defineProperty(navigator, 'canShare', { value: canShare, configurable: true })

    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock')
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    // Unexpected failure in shareOrPromptFile
    saveOrShareBlob(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), 'signed.pdf')
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError).toHaveBeenCalledWith('Could not download the file')

    // Unexpected failure on the one-tap retry button (shareFileDirectly)
    toastError.mockClear()
    saveOrShareBlob(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), 'retry.pdf')
    await vi.waitFor(() => expect(toastFn).toHaveBeenCalledTimes(1))
    const [, opts] = toastFn.mock.calls[0] as [string, { action: { onClick: () => void } }]
    opts.action.onClick()
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError).toHaveBeenCalledWith('Could not download the file')

    expect(createObjectUrlSpy).not.toHaveBeenCalled()
    expect(anchorClickSpy).not.toHaveBeenCalled()
  })
})
