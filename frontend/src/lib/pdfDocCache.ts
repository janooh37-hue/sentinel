/**
 * pdfDocCache — a small URL-keyed LRU of pdf.js `PDFDocumentProxy` objects.
 *
 * Before this, every zoom step, paper switch and remount re-fetched the bytes
 * and re-parsed the document (and nothing ever called `destroy()`, so each
 * parse leaked a worker-side document). Viewers now *lease* a document:
 *
 *   const lease = await leasePdfUrl(url)   // same proxy for the same URL
 *   … render lease.doc …
 *   lease.release()                        // on cleanup / unmount
 *
 * A document is destroyed when it is evicted (more than `PDF_DOC_CACHE_SIZE`
 * loaded entries, least-recently-used idle one first) — never while a lease is
 * still held. Idle entries older than `IDLE_TTL_MS` are dropped instead of
 * reused. A paper whose bytes change gets a new URL (see `recordPapers`), and
 * `invalidatePdfDocs` / `purgePdfCaches` forget entries after a mutation, so
 * replaced files are never served stale. A failed load is never cached, so a
 * "Retry" refetches.
 */
import * as pdfjsLib from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'

import { registerPdfCachePurger } from '@/lib/pdfCachePurge'
import { base64ToBytes, pdfWorkerUrl, toBase64Url } from '@/lib/pdf'

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl

export const PDF_DOC_CACHE_SIZE = 3
const IDLE_TTL_MS = 30_000

export interface PdfDocLease {
  readonly doc: PDFDocumentProxy
  /** Idempotent. The document stays cached (idle) until evicted. */
  release: () => void
}

interface Entry {
  key: string
  refs: number
  controller: AbortController
  promise: Promise<PDFDocumentProxy>
  doc: PDFDocumentProxy | null
  releasedAt: number
}

// Map insertion order = recency (oldest first); a touch re-inserts.
const entries = new Map<string, Entry>()
const cachedBlobs = new Map<string, Blob>()

function rememberPdfBlob(key: string, blob: Blob): void {
  cachedBlobs.delete(key)
  cachedBlobs.set(key, blob)
  while (cachedBlobs.size > PDF_DOC_CACHE_SIZE) {
    const oldest = cachedBlobs.keys().next().value
    if (oldest === undefined) break
    cachedBlobs.delete(oldest)
  }
}

function stripRevParam(url: string): string {
  const qIndex = url.indexOf('?')
  if (qIndex === -1) return url
  const params = new URLSearchParams(url.slice(qIndex + 1))
  params.delete('rev')
  const rest = params.toString()
  return rest ? `${url.slice(0, qIndex)}?${rest}` : url.slice(0, qIndex)
}

/**
 * Return cached PDF bytes for a URL already loaded by `leasePdfUrl`, or
 * `undefined` on a miss. Used by iOS standalone PWA downloads so `navigator.share`
 * can open synchronously inside the tap gesture with zero network wait.
 */
export function getCachedPdfBlob(url: string): Blob | undefined {
  const exact = cachedBlobs.get(url)
  if (exact) return exact
  // Callers like RecordDock hold the base `signed_pdf_url` while DocPdfCanvas
  // leases the same endpoint with `?rev=<n>`. Only match when the caller itself
  // carries no `rev` query param, and never across differing semantic params
  // (`original=true`, `format=...`, `version_id=...`).
  const qIndex = url.indexOf('?')
  if (qIndex !== -1 && new URLSearchParams(url.slice(qIndex + 1)).has('rev')) return undefined
  let matched: Blob | undefined
  for (const [key, blob] of cachedBlobs) {
    if (stripRevParam(key) === url) matched = blob
  }
  return matched
}

function destroyQuietly(target: { destroy: () => Promise<void> }): void {
  try {
    // Best-effort cleanup: a rejected destroy (or a test stub without one) is ignored.
    void Promise.resolve(target.destroy()).catch(() => undefined)
  } catch {
    // ignore
  }
}

function drop(entry: Entry): void {
  if (entries.get(entry.key) === entry) entries.delete(entry.key)
  // pdf.js 6 has no `PDFDocumentProxy.destroy()`; the loading task owns the document.
  if (entry.doc) destroyQuietly(entry.doc.loadingTask)
  else entry.controller.abort()
}

/**
 * Forget every entry whose key matches (a key prefix, or a predicate). Idle
 * documents are destroyed; documents still leased are only forgotten — their
 * holders keep rendering and destroy them on release, and the next lease of the
 * key refetches.
 */
export function invalidatePdfDocs(match: string | ((key: string) => boolean)): void {
  const matches = typeof match === 'string' ? (key: string) => key.startsWith(match) : match
  for (const key of [...cachedBlobs.keys()]) {
    if (matches(key)) cachedBlobs.delete(key)
  }
  for (const entry of [...entries.values()]) {
    if (!matches(entry.key)) continue
    if (entry.refs === 0) {
      drop(entry)
    } else if (entries.get(entry.key) === entry) {
      entries.delete(entry.key)
    }
  }
}

registerPdfCachePurger(() => invalidatePdfDocs(() => true))

/** Evict least-recently-used idle documents until at most N are loaded. */
function trim(): void {
  let loaded = 0
  for (const e of entries.values()) if (e.doc) loaded += 1
  if (loaded <= PDF_DOC_CACHE_SIZE) return
  for (const e of [...entries.values()]) {
    if (loaded <= PDF_DOC_CACHE_SIZE) break
    if (e.doc && e.refs === 0) {
      drop(e)
      loaded -= 1
    }
  }
}

/**
 * Lease the document cached under `key`, loading it with `load` (which returns
 * the raw PDF bytes) on a miss. Concurrent leases of one key share one load.
 * Aborting `signal` before the document resolves releases the lease and
 * rejects with an `AbortError`.
 */
export function leasePdfDoc(
  key: string,
  load: (signal: AbortSignal) => Promise<Uint8Array>,
  signal?: AbortSignal,
): Promise<PdfDocLease> {
  let entry = entries.get(key)
  if (entry?.doc && entry.refs === 0 && Date.now() - entry.releasedAt > IDLE_TTL_MS) {
    drop(entry)
    entry = undefined
  }
  if (!entry) {
    const controller = new AbortController()
    const created: Entry = {
      key,
      refs: 0,
      controller,
      doc: null,
      releasedAt: Date.now(),
      promise: Promise.resolve(null as unknown as PDFDocumentProxy),
    }
    created.promise = load(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
        const task = pdfjsLib.getDocument({ data, disableFontFace: true })
        // An abort while pdf.js is still parsing must stop the worker-side load too.
        controller.signal.addEventListener('abort', () => destroyQuietly(task), { once: true })
        return task.promise
      })
      .then((doc) => {
        if (controller.signal.aborted) {
          // Every lease was released while loading — nothing wants it.
          destroyQuietly(doc.loadingTask)
          throw new DOMException('Aborted', 'AbortError')
        }
        created.doc = doc
        trim()
        return doc
      })
      .catch((err: unknown) => {
        if (entries.get(key) === created) entries.delete(key)
        throw err
      })
    // Leases attach their own handlers; this keeps a load nobody awaits (all
    // leases aborted first) from surfacing as an unhandled rejection.
    created.promise.catch(() => undefined)
    entries.set(key, created)
    entry = created
  } else {
    // touch → most recently used
    entries.delete(key)
    entries.set(key, entry)
  }

  const held = entry
  held.refs += 1
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    held.refs -= 1
    held.releasedAt = Date.now()
    if (held.refs > 0) return
    const cached = entries.get(held.key) === held
    if (!held.doc) {
      // Nobody is waiting on the in-flight load any more.
      held.controller.abort()
      if (cached) entries.delete(held.key)
      return
    }
    // Forgotten by `invalidatePdfDocs` while leased: destroy now, nothing can reuse it.
    if (!cached) destroyQuietly(held.doc.loadingTask)
    else trim()
  }

  return new Promise<PdfDocLease>((resolve, reject) => {
    const onAbort = (): void => {
      release()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    held.promise.then(
      (doc) => {
        signal?.removeEventListener('abort', onAbort)
        if (signal?.aborted) return
        resolve({ doc, release })
      },
      (err: unknown) => {
        signal?.removeEventListener('abort', onAbort)
        release()
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

/** Class of load failure the caller can tell apart (404 = never generated). */
export class PdfFetchError extends Error {
  readonly status: number
  constructor(status: number) {
    super(`HTTP ${status}`)
    this.name = 'PdfFetchError'
    this.status = status
  }
}

/**
 * Lease a PDF by its inline-view URL. The bytes are fetched as
 * `?encoding=base64` text so IDM / the browser PDF handler cannot claim them.
 */
export function leasePdfUrl(url: string, signal?: AbortSignal): Promise<PdfDocLease> {
  return leasePdfDoc(
    url,
    async (loadSignal) => {
      const res = await fetch(toBase64Url(url), { credentials: 'same-origin', signal: loadSignal })
      if (!res.ok) throw new PdfFetchError(res.status)
      const bytes = base64ToBytes(await res.text())
      // Copy before pdf.js transfers `bytes.buffer` to its worker so iOS
      // standalone PWA share/save can reuse the bytes synchronously on tap.
      rememberPdfBlob(url, new Blob([bytes.slice()], { type: 'application/pdf' }))
      return bytes
    },
    signal,
  )
}

/** Lease a PDF whose base64 bytes are already in memory (`sourceKey` = identity). */
export function leasePdfBase64(
  sourceKey: string,
  base64: string,
  signal?: AbortSignal,
): Promise<PdfDocLease> {
  return leasePdfDoc(`base64:${sourceKey}`, () => Promise.resolve(base64ToBytes(base64)), signal)
}

/** Test seam: destroy and forget every entry. */
export function clearPdfDocCache(): void {
  for (const e of [...entries.values()]) drop(e)
  entries.clear()
  cachedBlobs.clear()
}
