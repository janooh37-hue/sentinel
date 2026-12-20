import { ApiError } from '@/lib/api'
import { base64ToBytes } from '@/lib/pdf'

import { MAX_PREVIEW_BYTES, PreviewError, type PreviewFailure } from './previewFormats'

export interface PreviewFile {
  id?: string | number
  name: string
  size: number
  load: (signal?: AbortSignal, action?: 'preview' | 'download') => Promise<Blob>
  canDownload?: boolean
  onEvent?: (action: 'preview' | 'download') => void | Promise<void>
  /** A per-file, currently authorized converter route relative to /api/v1. */
  previewPath?: string
  /** Override the converter's HEAD for a source with a different access probe. */
  checkAccess?: (signal: AbortSignal) => Promise<void>
}

export interface ArchiveMember {
  id: string
  name: string
  size: number
  can_preview: boolean
}

export interface ArchiveListing {
  kind: 'archive'
  entries: ArchiveMember[]
  truncated: boolean
}

export interface ConversionOptions {
  mode?: 'print'
  password?: string
  member?: string
  memberMode?: 'preview' | 'print'
  memberPassword?: string
  encoding?: 'base64'
}

const failures: Readonly<Record<string, PreviewFailure>> = {
  PREVIEW_UNSUPPORTED: 'unsupported',
  PREVIEW_INVALID: 'invalid',
  PREVIEW_LIMIT: 'limit',
  PREVIEW_LOCKED: 'locked',
  PREVIEW_UNAVAILABLE: 'unavailable',
  PREVIEW_CHANGED: 'changed',
}

function statusIsDenied(status: number): boolean {
  return status === 401 || status === 403 || status === 404 || status === 410
}

export function previewFailure(error: unknown): PreviewFailure {
  if (error instanceof PreviewError) return error.reason
  if (error instanceof ApiError) {
    if (Object.hasOwn(failures, error.code)) return failures[error.code]
    if (statusIsDenied(error.status)) return 'access'
  }
  return 'unavailable'
}

async function fail(response: Response): Promise<never> {
  const body = await response.json().catch(() => null) as { error?: { code?: string } } | null
  const code = body?.error?.code
  if (code && Object.hasOwn(failures, code)) throw new PreviewError(failures[code])
  if (statusIsDenied(response.status)) throw new PreviewError('access')
  if (response.status === 413) throw new PreviewError('limit')
  throw new PreviewError('unavailable')
}

function authenticated(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
}

/** Check access without fetching bytes, converting, or recording activity. */
export async function checkPreviewAccess(file: PreviewFile, signal: AbortSignal): Promise<void> {
  if (file.checkAccess) return file.checkAccess(signal)
  if (!file.previewPath) return
  const response = await authenticated(`/api/v1${file.previewPath}`, { method: 'HEAD', signal })
  if (!response.ok) await fail(response)
}

export async function loadPreviewOriginal(url: string, signal?: AbortSignal, pdfBase64Url?: string): Promise<Blob> {
  const response = await authenticated(url, { signal })
  if (!response.ok) await fail(response)
  const blob = await response.blob()
  if (blob.size || !pdfBase64Url) return blob
  // Some packaged clients / download managers intercept online PDF responses.
  // The existing mail endpoint provides the binary-safe base64 escape hatch.
  const fallback = await authenticated(pdfBase64Url, { signal })
  if (!fallback.ok) await fail(fallback)
  const encoded = await fallback.text()
  if (encoded.length > 4 * Math.ceil(MAX_PREVIEW_BYTES / 3)) throw new PreviewError('limit')
  return new Blob([base64ToBytes(encoded)], { type: 'application/pdf' })
}

export async function convertPreview(file: PreviewFile, options: ConversionOptions, signal: AbortSignal): Promise<Response> {
  const body = new FormData()
  if (!file.previewPath) {
    const original = await file.load(signal)
    signal.throwIfAborted()
    if (original.size > MAX_PREVIEW_BYTES) throw new PreviewError('limit')
    if (!original.size) throw new PreviewError('invalid')
    body.set('file', original, file.name)
  }
  if (options.mode) body.set('mode', options.mode)
  if (options.password) body.set('password', options.password)
  if (options.member) body.set('member', options.member)
  if (options.memberMode) body.set('member_mode', options.memberMode)
  if (options.memberPassword) body.set('member_password', options.memberPassword)
  let path = file.previewPath ?? '/book-post/files/preview'
  if (options.encoding) path += `${path.includes('?') ? '&' : '?'}encoding=${options.encoding}`
  const response = await authenticated(`/api/v1${path}`, { method: 'POST', body, signal })
  if (!response.ok) await fail(response)
  return response
}
