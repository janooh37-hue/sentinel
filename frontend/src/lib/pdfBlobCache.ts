// Kept separate from pdf.js: iOS standalone sharing must read the cached
// bytes synchronously in the tap handler, without loading the renderer.
export const PDF_CACHE_SIZE = 3

const blobs = new Map<string, Blob>()

export function rememberPdfBlob(url: string, blob: Blob): void {
  blobs.delete(url)
  blobs.set(url, blob)
  if (blobs.size > PDF_CACHE_SIZE) {
    blobs.delete(blobs.keys().next().value!)
  }
}

export function forgetPdfBlobs(matches: (url: string) => boolean): void {
  for (const url of blobs.keys()) {
    if (matches(url)) blobs.delete(url)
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

export function getCachedPdfBlob(url: string): Blob | undefined {
  const exact = blobs.get(url)
  if (exact) return exact
  // The viewer adds a revision cache buster to the download URL. A caller
  // without it may reuse the newest such entry, but never across other params.
  const qIndex = url.indexOf('?')
  if (qIndex !== -1 && new URLSearchParams(url.slice(qIndex + 1)).has('rev')) return undefined
  let matched: Blob | undefined
  for (const [key, blob] of blobs) {
    if (stripRevParam(key) === url) matched = blob
  }
  return matched
}
