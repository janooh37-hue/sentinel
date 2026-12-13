/**
 * iOS standalone PWA file download & share helper.
 *
 * When GSSG Manager is launched from the iOS Home Screen (`display-mode:
 * standalone` / `navigator.standalone`), navigating to a same-origin PDF via
 * `<a href target="_blank">`, `<a download>`, or `window.open()` replaces the
 * standalone WebView with Apple's bare inline PDF viewer — no Back button, no
 * Share button, and no download control, leaving the user stuck.
 *
 * In iOS standalone mode we intercept file downloads/opens and hand a typed
 * `File` to Web Share API Level 2 (`navigator.share({ files: [file] })`),
 * which opens the native iOS Share Sheet so the user can send straight to
 * WhatsApp, AirDrop, Mail, Print, or tap "Save to Files".
 *
 * Important iOS WebKit constraints handled here:
 * - Pass ONLY `{ files: [file] }` (never `title`/`text`/`url` alongside
 *   `files`, which breaks WhatsApp and Save to Files on iOS Safari).
 * - Reuse cached PDF bytes from `pdfBlobCache` when the document is already on
 *   screen so `navigator.share()` runs synchronously within the tap gesture.
 * - If an uncached fetch outlives WebKit's user-activation window and
 *   `navigator.share()` rejects with `NotAllowedError`, surface a persistent
 *   one-tap "Share / Save" action toast whose tap invokes `navigator.share()`
 *   synchronously with the already-fetched `File`.
 * - Outside iOS standalone PWAs (desktop, Android, regular Safari), standard
 *   browser download/tab behavior is untouched.
 */
import type { MouseEvent } from 'react'
import i18n from 'i18next'

import { getCachedPdfBlob } from '@/lib/pdfBlobCache'
import { toast } from '@/lib/toast'

const LOADING_TOAST_DELAY_MS = 350

const EXTENSION_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  txt: 'text/plain',
}

const MIME_EXTENSION: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
}

const inFlightUrls = new Set<string>()

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false
  const nav = window.navigator as Navigator & { standalone?: boolean }
  if (nav.standalone === true) return true
  return Boolean(window.matchMedia?.('(display-mode: standalone)').matches)
}

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  // iPhone / iPod / iPad, plus iPadOS 13+ which identifies as MacIntel with touch.
  return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

export function isIosStandalonePwa(): boolean {
  return isStandalonePwa() && isIosDevice()
}

/**
 * Sanitize a filename so iOS Files, WhatsApp, and Windows never choke on path
 * separators (e.g. record refs like `2026/0142`), control chars, or bidi marks.
 */
export function sanitizeShareFilename(name: string | null | undefined, fallback = 'document.pdf'): string {
  if (!name) return fallback
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[/\\:*?"<>|\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^-+|-+$/g, '')
    .trim()
  return cleaned || fallback
}

export function filenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim())
    } catch {
      // Malformed percent-encoding: fall through to plain filename.
    }
  }
  const plain = /filename=(?!\*)"?([^";]+)"?/i.exec(header)
  return plain ? plain[1].trim() : null
}

function filenameFromUrl(url: string): string | null {
  const path = url.split(/[?#]/, 1)[0]
  const segment = path.split('/').filter(Boolean).pop()
  if (!segment || !segment.includes('.')) return null
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function inferMimeType(contentType: string | null | undefined, filename: string): string {
  const normalized = contentType?.split(';', 1)[0]?.trim().toLowerCase()
  if (normalized && normalized !== 'application/octet-stream' && normalized !== 'binary/octet-stream') {
    return normalized
  }
  const ext = filename.split('.').pop()?.toLowerCase()
  if (ext && Object.hasOwn(EXTENSION_MIME, ext)) return EXTENSION_MIME[ext]
  return normalized || 'application/octet-stream'
}

function ensureExtension(filename: string, mimeType: string): string {
  const expected = MIME_EXTENSION[mimeType]
  if (!expected) return filename
  if (filename.toLowerCase().endsWith(expected)) return filename
  if (expected === '.jpg' && filename.toLowerCase().endsWith('.jpeg')) return filename
  return `${filename}${expected}`
}

function buildShareFile(blob: Blob, rawFilename: string | null | undefined, contentType?: string | null): File {
  const baseName = sanitizeShareFilename(rawFilename, 'document.pdf')
  const mimeType = inferMimeType(contentType || blob.type, baseName)
  const finalName = ensureExtension(baseName, mimeType)
  const typedBlob = blob.type === mimeType ? blob : new Blob([blob], { type: mimeType })
  return new File([typedBlob], finalName, { type: mimeType })
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.append(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    // Defer revocation by one task so Firefox does not cancel the download.
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }
}

function hasWebShareFilesApi(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function'
  )
}

function canShareFiles(file: File): boolean {
  if (!hasWebShareFilesApi()) return false
  try {
    return navigator.canShare({ files: [file] })
  } catch {
    return false
  }
}

function errorName(err: unknown): string {
  if (err && typeof err === 'object' && 'name' in err && typeof err.name === 'string') {
    return err.name
  }
  return ''
}

async function shareFileDirectly(file: File): Promise<void> {
  if (!canShareFiles(file)) {
    toast.error(i18n.t('common.shareUnavailablePwa'))
    return
  }
  try {
    // Pass ONLY `{ files }` — adding `title`/`text`/`url` alongside `files`
    // breaks WhatsApp attachments and Save to Files on iOS Safari.
    await navigator.share({ files: [file] })
  } catch (err) {
    const name = errorName(err)
    if (name === 'AbortError' || name === 'InvalidStateError') return
    toast.error(i18n.t('common.downloadFailed'))
  }
}

async function shareOrPromptFile(file: File): Promise<void> {
  if (!canShareFiles(file)) {
    toast.error(i18n.t('common.shareUnavailablePwa'))
    return
  }
  try {
    await navigator.share({ files: [file] })
  } catch (err) {
    const name = errorName(err)
    if (name === 'AbortError' || name === 'InvalidStateError') return
    if (name === 'NotAllowedError') {
      // WebKit's transient user-activation window expired while the file was
      // being fetched or rendered. Offer a one-tap button whose click runs
      // `navigator.share` synchronously with zero async delay.
      toast(i18n.t('common.fileReadyToShare'), {
        id: `pwa-share-ready:${file.name}`,
        description: `\u2066${file.name}\u2069`,
        duration: Infinity,
        action: {
          label: i18n.t('common.shareOrSave'),
          onClick: () => {
            void shareFileDirectly(file)
          },
        },
      })
      return
    }
    toast.error(i18n.t('common.downloadFailed'))
  }
}

/**
 * Save or share an already-fetched `Blob`.
 *
 * - On iOS standalone PWA: opens the native iOS Share Sheet (WhatsApp, Save to
 *   Files, AirDrop, Print), with automatic one-tap fallback if gesture expired.
 * - Elsewhere: triggers a standard `<a download>` (or opens in a new tab when
 *   `openInTab` is set).
 */
export function saveOrShareBlob(
  blob: Blob,
  filename: string,
  opts?: { openInTab?: boolean; revokeAfterMs?: number },
): void {
  if (isIosStandalonePwa()) {
    const file = buildShareFile(blob, filename)
    void shareOrPromptFile(file)
    return
  }
  if (opts?.openInTab) {
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank', 'noopener')
    setTimeout(() => URL.revokeObjectURL(url), opts.revokeAfterMs ?? 60_000)
    return
  }
  triggerBlobDownload(blob, filename)
}

/**
 * Download or share a same-origin file URL.
 *
 * - On iOS standalone PWA: never navigates to an inline PDF. Uses cached PDF
 *   bytes synchronously if available, otherwise fetches with credentials and
 *   opens the native iOS Share Sheet.
 * - Elsewhere: uses a transient `<a download>` anchor.
 */
export function downloadOrShareUrl(url: string, fallbackFilename?: string): void {
  if (!isIosStandalonePwa()) {
    const anchor = document.createElement('a')
    anchor.href = url
    if (fallbackFilename) anchor.download = fallbackFilename
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    return
  }

  if (!hasWebShareFilesApi()) {
    toast.error(i18n.t('common.shareUnavailablePwa'))
    return
  }

  // Fast path: if DocPdfCanvas already loaded this PDF, build the File and
  // call `navigator.share` synchronously inside the click turn (zero await).
  const cached = getCachedPdfBlob(url)
  if (cached) {
    const file = buildShareFile(cached, fallbackFilename ?? filenameFromUrl(url) ?? 'document.pdf', 'application/pdf')
    void shareOrPromptFile(file)
    return
  }

  if (inFlightUrls.has(url)) return
  inFlightUrls.add(url)

  let loadingToastId: string | number | undefined
  const loadingTimer = setTimeout(() => {
    loadingToastId = toast.loading(i18n.t('common.preparingFile'))
  }, LOADING_TOAST_DELAY_MS)

  void (async () => {
    try {
      const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const blob = await res.blob()
      const headerName = filenameFromContentDisposition(res.headers.get('content-disposition'))
      const file = buildShareFile(
        blob,
        headerName ?? fallbackFilename ?? filenameFromUrl(url) ?? 'document.pdf',
        res.headers.get('content-type'),
      )
      clearTimeout(loadingTimer)
      if (loadingToastId !== undefined) toast.dismiss(loadingToastId)
      await shareOrPromptFile(file)
    } catch {
      clearTimeout(loadingTimer)
      if (loadingToastId !== undefined) {
        toast.error(i18n.t('common.downloadFailed'), { id: loadingToastId })
      } else {
        toast.error(i18n.t('common.downloadFailed'))
      }
    } finally {
      inFlightUrls.delete(url)
    }
  })()
}

/**
 * Click interceptor for `<a href>` file download / PDF-view links.
 *
 * Returns `true` when intercepted on an iOS standalone PWA (preventing the
 * dead-end inline PDF navigation); returns `false` on desktop, Android, and
 * regular Safari so native anchor behavior is completely unchanged.
 */
export function interceptPwaFileClick(
  event: MouseEvent<HTMLElement>,
  url: string,
  fallbackFilename?: string,
): boolean {
  if (!isIosStandalonePwa()) return false
  event.preventDefault()
  downloadOrShareUrl(url, fallbackFilename)
  return true
}
