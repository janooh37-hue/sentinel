/**
 * The workbook filename, taken from `content-disposition`.
 *
 * The deliverables' names are Arabic, so FastAPI sends them RFC 5987 encoded.
 * What matters here is the FALLBACK path: when the encoded form is unusable the
 * caller's own name must be what lands on disk, never a fragment of the header.
 * A workbook saved under a garbage name is a wrong file sent to a client.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from './api'

function mockAttachment(disposition: string | null, draftHeader?: string): void {
  const headers = new Headers()
  if (disposition !== null) headers.set('Content-Disposition', disposition)
  if (draftHeader !== undefined) headers.set('X-Timesheet-Draft', draftHeader)
  vi.stubGlobal('fetch', vi.fn(async () => new Response('workbook', { headers })))
}

const MONTH = { year: 2026, month: 7, sheet: 'main', variant: 'attendance' } as const

describe('timesheet export filename', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('decodes the RFC 5987 form', async () => {
    mockAttachment("attachment; filename*=UTF-8''%D9%83%D8%B4%D9%81.xlsx")
    const file = await api.fetchTimesheetExport(MONTH, 'fallback.xlsx')
    expect(file.filename).toBe('كشف.xlsx')
  })

  it('prefers the encoded form over the ASCII one', async () => {
    mockAttachment('attachment; filename="kashf.xlsx"; filename*=UTF-8\'\'%D9%83.xlsx')
    const file = await api.fetchTimesheetExport(MONTH, 'fallback.xlsx')
    expect(file.filename).toBe('ك.xlsx')
  })

  it('falls back to the caller name when the escape is malformed, never to header text', async () => {
    // `%D9` is an incomplete UTF-8 sequence, so `decodeURIComponent` throws and
    // the plain-form regex runs against a header that has no plain form. It
    // must not capture the `*=UTF-8''…` tail.
    mockAttachment("attachment; filename*=UTF-8''%D9")
    const file = await api.fetchTimesheetExport(MONTH, 'كشف حضور شهر يوليو.xlsx')
    expect(file.filename).toBe('كشف حضور شهر يوليو.xlsx')
    expect(file.filename).not.toContain('UTF-8')
    expect(file.filename).not.toContain('*=')
  })

  it('falls back when the header is absent entirely', async () => {
    mockAttachment(null)
    const file = await api.fetchTimesheetExport(MONTH, 'fallback.xlsx')
    expect(file.filename).toBe('fallback.xlsx')
  })
})

describe('timesheet export query', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    { force: true, expected: 'true' },
    { force: false, expected: null },
    { force: undefined, expected: null },
  ])('serializes force=$force as $expected', async ({ force, expected }) => {
    mockAttachment(null)

    await api.fetchTimesheetExport({ ...MONTH, variant: 'statistics', force }, 'fallback.xlsx')

    const input = vi.mocked(fetch).mock.calls[0]?.[0]
    const url = new URL(String(input), window.location.origin)
    expect(url.searchParams.get('variant')).toBe('statistics')
    expect(url.searchParams.get('force')).toBe(expected)
  })

  it.each([
    { header: 'true', draft: true },
    { header: 'false', draft: false },
    { header: undefined, draft: false },
  ])('recognizes a draft only with the server marker (header=$header)', async ({ header, draft }) => {
    mockAttachment(null, header)

    const file = await api.fetchTimesheetExport(
      { ...MONTH, variant: 'statistics', force: true },
      'fallback.xlsx',
    )

    expect(file.draft).toBe(draft)
  })
})
