import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api, type OfficeHolidayCalendarRead, type OfficeHolidayEntry } from '@/lib/api'
import { workforceAccessOptions } from '@/lib/workforceGlance'
import ar from '@/locales/ar.json'
import en from '@/locales/en.json'

import { HolidayCalendarManager } from './HolidayCalendarManager'

const copy = en.attendance.holidays
const eid: OfficeHolidayEntry = { day: '2027-03-09', name: { en: 'Eid', ar: 'العيد' }, source: 'estimated' }
const fixed: OfficeHolidayEntry = { day: '2027-01-01', name: { en: 'New Year', ar: 'رأس السنة' }, source: 'statutory' }
const ramadan: OfficeHolidayEntry = { day: '2027-03-08', name: { en: '30 Ramadan', ar: '30 رمضان' }, source: 'conditional' }
const year: OfficeHolidayCalendarRead = { year: 2027, entries: [eid, fixed, ramadan], announcements: [] }
const response = (data: OfficeHolidayCalendarRead, etag = '"v1"') => Response.json(data, { headers: { etag } })
const fetchMock = vi.fn<typeof fetch>()

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(workforceAccessOptions().queryKey, { workforce_access_tier: 'organization', scopes: [] })
  vi.stubGlobal('fetch', fetchMock)
  render(<QueryClientProvider client={client}><HolidayCalendarManager currentYear={2027} /></QueryClientProvider>)
  return client
}

async function open(first = response(year)) {
  vi.spyOn(api, 'getWorkforceAccess').mockResolvedValue({ workforce_access_tier: 'organization', scopes: [] })
  fetchMock.mockResolvedValueOnce(first)
  const client = mount()
  const user = userEvent.setup()
  const trigger = await screen.findByRole('button', { name: i18n.t('attendance.holidays.title') })
  expect(fetchMock).not.toHaveBeenCalled()
  await user.click(trigger)
  await screen.findByRole('dialog')
  return { client, user, trigger }
}

function input(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

function button(name: string | RegExp) {
  return screen.getByRole('button', { name })
}

function rowButton(name: string, action: RegExp) {
  const row = screen.getByText(name).closest('li')!
  return within(row).getByRole('button', { name: action })
}

function put(index: number, changes: unknown[], etag = '"v1"', calendarYear = 2027) {
  const [url, options] = fetchMock.mock.calls[index]
  expect(url).toBe(`/api/v1/workforce/office-holidays/${calendarYear}`)
  expect(options).toMatchObject({ method: 'PUT', headers: { 'If-Match': etag } })
  expect(JSON.parse(String(options?.body))).toEqual({ changes })
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  fetchMock.mockReset()
  await i18n.changeLanguage('en')
})

describe('Office holiday calendar', () => {
  it.each(['none', 'scoped', 'self'] as const)('does not flash a cached organization grant before or after %s resolves', async (tier) => {
    vi.spyOn(api, 'getWorkforceAccess').mockResolvedValue({ workforce_access_tier: tier, scopes: [] })
    const client = mount()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    await waitFor(() => expect(client.getQueryData(workforceAccessOptions().queryKey)?.workforce_access_tier).toBe(tier))
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('opens in date order and files an inclusive leap-day range next year without announcements', async () => {
    const { user, client, trigger } = await open()
    await screen.findByText(fixed.name.ar)
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/workforce/office-holidays/2027', expect.objectContaining({ method: 'GET' }))
    expect(screen.getAllByRole('listitem').map((li) => li.querySelector('time')?.dateTime))
      .toEqual([fixed.day, ramadan.day, eid.day])
    const keys = [['attendance-day', '2028-02-29'], ['attendance-case', 3], ['attendance-exceptions'],
      ['employee-attendance', 'E1'], ['workforce', 'snapshot'], ['workforce', 'coverage'], ['company-stats'], ['dashboard'], ['timesheet']]
    for (const key of keys) client.setQueryData(key, {})
    const next = { year: 2028, entries: [], announcements: [] }
    fetchMock.mockResolvedValueOnce(response(next, '"next"'))
    await user.click(button(/Next year/))
    await screen.findByText(copy.empty)
    expect(screen.getByRole('combobox')).toHaveValue('2028')
    await user.click(button(copy.add))
    expect(screen.getByLabelText(copy.date)).toHaveFocus()
    input(copy.date, '2028-02-28')
    input(copy.through, '2028-03-01')
    expect(screen.getByText(/February 28.*March 1.*2028/)).toBeVisible()
    const name = { en: 'Office closure', ar: 'إغلاق المكتب' }
    input(copy.nameEn, `  ${name.en} `)
    input(copy.nameAr, name.ar)
    const dates = ['2028-02-28', '2028-02-29', '2028-03-01']
    fetchMock.mockResolvedValueOnce(response({ ...next, entries: dates.map((day) => ({ day, name, source: 'manual' })) }, '"saved"'))
    await user.click(button(en.common.save))
    await screen.findByText(copy.saved)
    put(2, dates.map((day) => ({ day, name, reset: false })), '"next"', 2028)
    expect(screen.getAllByText(name.ar)).toHaveLength(3)
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('offers the full supported calendar window and accepts 100 characters in each name', async () => {
    const { user } = await open()
    await screen.findByText(fixed.name.en)
    const selector = screen.getByRole('combobox')
    expect(within(selector).queryByRole('option', { name: '2024' })).not.toBeInTheDocument()
    expect(within(selector).queryByRole('option', { name: '2100' })).not.toBeInTheDocument()
    for (const [index, day] of ['2025-01-01', '2099-12-31'].entries()) {
      const target = Number(day.slice(0, 4))
      fetchMock.mockResolvedValueOnce(response({ ...year, year: target, entries: [] }))
      await user.selectOptions(selector, String(target))
      await screen.findByText(copy.empty)
      await user.click(button(copy.add))
      const name = { en: 'a'.repeat(100), ar: 'س'.repeat(100) }
      input(copy.date, day)
      input(copy.nameEn, name.en)
      input(copy.nameAr, name.ar)
      fetchMock.mockResolvedValueOnce(response({ ...year, year: target, entries: [{ day, name, source: 'manual' }] }))
      await user.click(button(en.common.save))
      await screen.findByText(copy.saved)
      put(2 + 2 * index, [{ day, name, reset: false }], '"v1"', target)
    }
  })

  it('rejects reversed, out-of-year and overlapping ranges and blank names before writing', async () => {
    const { user } = await open()
    await user.click(await screen.findByRole('button', { name: copy.add }))
    input(copy.date, '2027-03-07')
    input(copy.nameEn, 'Office closure')
    input(copy.nameAr, 'إغلاق المكتب')
    for (const end of ['2027-03-06', '2028-01-01', '2027-03-10']) {
      input(copy.through, end)
      await user.click(button(en.common.save))
      expect(screen.getByRole('alert')).toHaveTextContent(end === '2027-03-10' ? /2027-03-0[89]/ : /2027/)
    }
    input(copy.through, '')
    input(copy.nameAr, '   ')
    await user.click(button(en.common.save))
    expect(screen.getByRole('alert')).toHaveTextContent(copy.invalidNames)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await user.keyboard('{Escape}')
    expect(button(copy.add)).toHaveFocus()
  })

  it('confirms a conditional date, then moves and renames an estimate atomically with the latest ETag', async () => {
    const { user } = await open()
    await screen.findByText(ramadan.name.en)
    await user.click(rowButton(ramadan.name.en, /Review/))
    const confirmed = { ...ramadan, source: 'manual' as const }
    fetchMock.mockResolvedValueOnce(response({ ...year, entries: [eid, confirmed, fixed] }, '"v2"'))
    await user.click(button(copy.confirm))
    await screen.findByText(copy.saved)
    put(1, [{ day: ramadan.day, name: ramadan.name, reset: false }])
    await user.click(rowButton(eid.name.en, /Review/))
    input(copy.date, fixed.day)
    await user.click(button(copy.confirm))
    expect(screen.getByRole('alert')).toHaveTextContent(fixed.day)
    const moved = { ...confirmed, day: '2027-03-10', name: { en: 'Eid holiday', ar: 'عطلة العيد' } }
    input(copy.date, moved.day)
    input(copy.nameEn, moved.name.en)
    input(copy.nameAr, moved.name.ar)
    fetchMock.mockResolvedValueOnce(response({ ...year, entries: [moved, confirmed, fixed] }, '"v3"'))
    await user.click(button(copy.confirm))
    await screen.findByText(moved.name.en)
    put(2, [{ day: eid.day, name: null, reset: false }, { day: moved.day, name: moved.name, reset: false }], '"v2"')
  })

  it('requires confirmation to remove and can restore a suppressed default or undo a manual override', async () => {
    const { user } = await open()
    await screen.findByText(fixed.name.en)
    const remove = rowButton(fixed.name.en, /Remove/)
    await user.click(remove)
    expect(button(en.common.cancel)).toHaveFocus()
    await user.click(button(en.common.cancel))
    expect(remove).toHaveFocus()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await user.click(remove)
    fetchMock.mockResolvedValueOnce(response({ ...year, entries: [{ ...fixed, source: 'removed' }, { ...eid, source: 'manual' }] }, '"v2"'))
    await user.click(button(en.common.remove))
    await screen.findByText(copy.source.removed)
    put(1, [{ day: fixed.day, name: null, reset: false }])
    for (const [index, entry] of [fixed, eid].entries()) {
      await user.click(rowButton(entry.name.en, /Restore default/))
      fetchMock.mockResolvedValueOnce(response({ ...year, entries: [fixed, { ...eid, source: index ? 'estimated' : 'manual' }] }, '"v3"'))
      await user.click(button(copy.restore))
      await screen.findByText(copy.saved)
      put(2 + index, [{ day: entry.day, name: null, reset: true }], index ? '"v3"' : '"v2"')
    }
    expect(rowButton(eid.name.en, /Review/)).toBeVisible()
  })

  it.each([409, 412])('pins an open edit to its original version and requires explicit reload after %i', async (status) => {
    const { user, client } = await open()
    await screen.findByText(fixed.name.en)
    await user.click(rowButton(fixed.name.en, /Edit/))
    input(copy.nameEn, 'My draft')
    client.setQueryData(['office-holidays', 2027], { data: year, etag: '"changed"' })
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code: 'WORKFORCE_VERSION_CONFLICT' } }, { status }))
    await user.click(button(en.common.save))
    expect(await screen.findByRole('alert')).toHaveTextContent(copy.conflict)
    expect(screen.getByLabelText(copy.nameEn)).toHaveValue('My draft')
    expect(screen.queryByRole('button', { name: en.common.save })).not.toBeInTheDocument()
    put(1, [{ day: fixed.day, name: { en: 'My draft', ar: fixed.name.ar }, reset: false }])
    fetchMock.mockResolvedValueOnce(response({ ...year, entries: [] }, '"latest"'))
    await user.click(button(copy.reload))
    expect(await screen.findByText(copy.empty)).toBeVisible()
  })

  it('recovers from load and save failures without losing the single-day draft', async () => {
    const { user } = await open(new Response(null, { status: 503 }))
    fetchMock.mockResolvedValueOnce(response(year))
    await user.click(await screen.findByRole('button', { name: en.common.retry }))
    await user.click(await screen.findByRole('button', { name: copy.add }))
    const day = '2027-12-31'
    input(copy.date, day)
    input(copy.nameEn, eid.name.en)
    input(copy.nameAr, eid.name.ar)
    fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    await user.click(button(en.common.save))
    expect(await screen.findByRole('alert')).toHaveTextContent(copy.saveFailed)
    expect(screen.getByLabelText(copy.date)).toHaveValue(day)
    fetchMock.mockResolvedValueOnce(response({ ...year, entries: [{ ...eid, day, source: 'manual' }] }))
    await user.click(button(en.common.save))
    await screen.findByText(copy.saved)
    put(3, [{ day, name: eid.name, reset: false }])
  })

  it('shows Arabic sources and previous publication years without leaking English-only headlines', async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage('ar')
    const { user } = await open(response({ ...year, announcements: [
      { published: '2026-12-29', title: 'News', title_ar: 'إعلان العطلة', slug: 'story', slug_ar: 'إعلان' },
      { published: '2027-03-07', title: 'English-only headline', slug: 'original' },
    ] }))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveAttribute('dir', 'rtl')
    await user.click(await screen.findByText(ar.attendance.tab.holidayNews))
    const link = screen.getByRole('link', { name: /إعلان العطلة/ })
    expect(link).toHaveTextContent('2026')
    expect(link).toHaveAttribute('href', `https://www.wam.ae/ar/article/${encodeURIComponent('إعلان')}`)
    expect(screen.getByRole('link', { name: /باللغة الإنجليزية/ })).toHaveAttribute('href', 'https://www.wam.ae/en/article/original')
    expect(dialog).not.toHaveTextContent('English-only headline')
    expect(screen.getByText(ar.attendance.holidays.source.conditional)).toBeVisible()
  })
})
