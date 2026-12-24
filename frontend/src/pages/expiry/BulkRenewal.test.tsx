import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import { api, ApiError, type ExpiryItem, type VaultEntry } from '@/lib/api'
import type { components } from '@/lib/api.types'
import i18n from '@/lib/i18n'
import { ExpiryPage } from './ExpiryPage'
import { matchFiles } from './renewalFiles'

vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => true }) }))
afterEach(() => { vi.restoreAllMocks() })

const passport: ExpiryItem = {
  employee_id: 'G0123', name_en: 'Test Employee', name_ar: null, doc_type: 'passport',
  expiry_date: '2020-01-01', days_remaining: -1, bucket: 'expired',
}
const id = { ...passport, doc_type: 'uae_id' } as const

function file(path: string) {
  const scan = new File(['%PDF-1.5'], path.split('/').pop()!)
  Object.defineProperty(scan, 'webkitRelativePath', { value: path })
  return scan
}

async function openBulkRenewal() {
  const user = userEvent.setup()
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ExpiryPage /></MemoryRouter></QueryClientProvider>)
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.title') }))
  return user
}

function chooseFolder(kind: ExpiryItem['doc_type'], files: File[]) {
  fireEvent.change(screen.getByLabelText(i18n.t(`expiry.bulk.${kind}`)), { target: { files } })
}

type ReviewResponse = components['schemas']['ExpiryReview']

function deferredReview() {
  let resolve!: (result: ReviewResponse) => void
  const promise = new Promise<ReviewResponse>(done => { resolve = done })
  return { promise, resolve }
}

const readPassport: ReviewResponse = {
  expiry: '2030-12-14', passport_no: 'A102030', digest: 'passport', today: '2026-01-15',
}
const readId: ReviewResponse = { ...readPassport, passport_no: null, digest: 'uae_id' }
const savedId: VaultEntry = {
  kind: 'uae_id', filename: 'id.jpg', modified: '2026-01-15', is_pdf: false, size_bytes: 12,
}

it('never guesses an employee, silently picks a duplicate or crosses document types', () => {
  const paths = ['G0123/scan.pdf', 'G-0123 copy.JPG', 'G0123/G٠٤٥٦.pdf', 'G01234.pdf', 'G123.pdf',
    'AG0123.pdf', 'G0123X.pdf', 'G0123.csv', 'G4567.png', 'G9876.png']
  const rows = matchFiles({ passport: paths.map(file), uae_id: [file('IDs/g٠١٢٣_new.png')] }, [
    passport, id, { ...passport, employee_id: 'G4567', bucket: 'critical' }, { ...id, employee_id: 'G9876' },
  ])
  expect(rows[0]?.item).toEqual(id)
  expect(rows.slice(1).map(row => row.issue)).toEqual([
    'duplicate', 'duplicate', 'ambiguous', 'unmatched', 'unmatched', 'noId', 'noId', 'invalid', 'unmatched', 'unmatched',
  ])
})

it('matches a digits-only filename exactly and treats both spellings as the same employee', () => {
  const rows = matchFiles({
    passport: [file('Passports/0123.pdf'), file('Passports/G0123.jpg')],
    uae_id: [file('IDs/G0123/٠١٢٣.PNG')],
  }, [passport, id])
  expect(rows.map(row => row.issue ?? row.item)).toEqual([id, 'duplicate', 'duplicate'])
})

it('does not guess from numeric folders, labels, dates or conflicting employee numbers', () => {
  const paths = ['0123/scan.pdf', 'passport-0123.jpg', '0123-2026.pdf', 'G0123/0456.pdf', '123.pdf']
  const rows = matchFiles({ passport: paths.map(file), uae_id: [] }, [passport])
  expect(rows.map(row => row.issue)).toEqual(['noId', 'noId', 'noId', 'ambiguous', 'unmatched'])
})

it('reviews both folders independent of report filters and saves only confirmed future dates', async () => {
  vi.spyOn(api, 'getExpiry').mockImplementation(async within => within === 0 ? [passport, id] : [])
  const scan = vi.spyOn(api, 'reviewRenewal').mockImplementation(async item => item === passport ? readPassport : { ...readId, expiry: null })
  const save = vi.spyOn(api, 'renewDocument').mockResolvedValue(savedId)
  const user = await openBulkRenewal()
  const pp = file('Passports/G0123/renewed.pdf')
  const eid = file('IDs/٠١٢٣.jpg')
  chooseFolder('passport', [pp, file('Passports/unrelated.pdf')])
  chooseFolder('uae_id', [eid])
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.review') }))
  const dates = await screen.findAllByLabelText(new RegExp(i18n.t('expiry.bulk.newDate')))
  expect(dates[0]).toHaveValue('2030-12-14')
  expect(scan.mock.calls.map(([item, f]) => [item.doc_type, f.name])).toEqual([['passport', pp.name], ['uae_id', eid.name]])
  expect(save).not.toHaveBeenCalled()
  await user.click(screen.getAllByRole('checkbox')[0]!)
  fireEvent.change(dates[1]!, { target: { value: '2026-01-15' } })
  expect(screen.getByRole('button', { name: i18n.t('expiry.bulk.confirm', { total: 0 }) })).toBeDisabled()
  fireEvent.change(dates[1]!, { target: { value: '2031-12-23' } })
  expect(screen.getAllByRole('checkbox')[1]).not.toBeChecked()
  await user.click(screen.getAllByRole('checkbox')[1]!)
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.confirm', { total: 1 }) }))
  expect(await screen.findByRole('status')).toHaveTextContent(i18n.t('expiry.bulk.summary', { saved: 1, remaining: 2 }))
  expect(save).toHaveBeenCalledExactlyOnceWith(id, eid, '2031-12-23', 'uae_id', null)
  const number = screen.getByLabelText(new RegExp(i18n.t('expiry.bulk.passportNumber')))
  expect(number).toHaveValue('A102030')
  await user.clear(number)
  expect(screen.getByRole('checkbox')).toBeDisabled()
  await user.type(number, 'b٠٢٣٤٥٦')
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  await user.click(screen.getByRole('checkbox'))
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.confirm', { total: 1 }) }))
  expect(save).toHaveBeenLastCalledWith(passport, pp, '2030-12-14', 'passport', 'B023456')
})

it('shows matched files and accepts corrections without waiting for later scans', async () => {
  vi.spyOn(api, 'getExpiry').mockResolvedValue([passport, id])
  const first = deferredReview()
  const later = deferredReview()
  const scan = vi.spyOn(api, 'reviewRenewal').mockReturnValueOnce(first.promise).mockReturnValueOnce(later.promise)
  const save = vi.spyOn(api, 'renewDocument').mockResolvedValue(savedId)
  const user = await openBulkRenewal()
  const passportPath = 'Passports/G0123.pdf'
  const idPath = 'IDs/G0123.jpg'
  const eid = file(idPath)
  chooseFolder('passport', [file(passportPath)])
  chooseFolder('uae_id', [eid])

  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.review') }))
  const passportRow = within(screen.getByText(passportPath).closest('li')!)
  const idRow = within(screen.getByText(idPath).closest('li')!)
  expect(passportRow.getByRole('button', { name: i18n.t('common.preview') })).toBeEnabled()
  expect(idRow.getByRole('button', { name: i18n.t('common.preview') })).toBeEnabled()
  expect(idRow.getByText(i18n.t('expiry.bulk.queued'))).toBeVisible()
  expect(scan).toHaveBeenCalledTimes(1)

  await act(async () => first.resolve({ ...readPassport, expiry: null, passport_no: null }))
  expect(screen.getByRole('progressbar', { name: i18n.t('expiry.bulk.checking', { done: 1, total: 2 }) })).toBeVisible()
  expect(idRow.getByText(i18n.t('expiry.bulk.reading'))).toBeVisible()
  expect(passportRow.getByText(i18n.t('expiry.bulk.detailsRequired'))).toBeVisible()
  const date = passportRow.getByLabelText(new RegExp(i18n.t('expiry.bulk.newDate')))
  const number = passportRow.getByLabelText(new RegExp(i18n.t('expiry.bulk.passportNumber')))
  expect(date).toHaveValue('')
  expect(number).toHaveValue('')
  expect(date).toBeValid()
  expect(number).toBeValid()
  expect(date).toHaveAccessibleDescription(i18n.t('expiry.bulk.enterDate'))
  expect(number).toHaveAccessibleDescription(i18n.t('expiry.bulk.enterNumber'))
  expect(passportRow.getByRole('checkbox')).toBeDisabled()

  fireEvent.change(date, { target: { value: '2031-12-23' } })
  await user.type(number, 'B٠٢٣٤٥٦')
  expect(passportRow.getByRole('checkbox')).not.toBeChecked()
  await act(async () => later.resolve(readId))
  expect(date).toHaveValue('2031-12-23')
  expect(number).toHaveValue('B023456')
  expect(passportRow.getByRole('checkbox')).not.toBeChecked()

  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.confirm', { total: 1 }) }))
  expect(save).toHaveBeenCalledExactlyOnceWith(id, eid, '2030-12-14', 'uae_id', null)
})

it('does not reselect a scanned passport after clearing and correcting a required field', async () => {
  vi.spyOn(api, 'getExpiry').mockResolvedValue([passport])
  vi.spyOn(api, 'reviewRenewal').mockResolvedValue(readPassport)
  const user = await openBulkRenewal()
  chooseFolder('passport', [file('Passports/G0123.pdf')])
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.review') }))
  const number = await screen.findByDisplayValue('A102030')
  const include = screen.getByRole('checkbox')
  expect(include).toBeChecked()
  await user.clear(number)
  await user.type(number, 'B023456')
  expect(include).not.toBeChecked()
  expect(screen.getByRole('button', { name: i18n.t('expiry.bulk.confirm', { total: 0 }) })).toBeDisabled()
  await user.click(include)
  const date = screen.getByLabelText(new RegExp(i18n.t('expiry.bulk.newDate')))
  fireEvent.change(date, { target: { value: '2020-01-01' } })
  fireEvent.change(date, { target: { value: '2035-01-01' } })
  expect(include).not.toBeChecked()
})

it.each([
  { error: new TypeError('offline'), failure: 'scanFailed' },
  { error: new ApiError(503, 'RENEWAL_BUSY', 'busy'), failure: 'scanBusy' },
  { error: new ApiError(503, 'RENEWAL_INCOMPLETE', 'timeout'), failure: 'incomplete' },
])('keeps earlier results on Stop and retries $failure only on request', async ({ error, failure }) => {
  const pendingId = { ...id, employee_id: 'G0456' }
  vi.spyOn(api, 'getExpiry').mockResolvedValue([passport, id, pendingId])
  const interrupted = deferredReview()
  const scan = vi.spyOn(api, 'reviewRenewal')
    .mockResolvedValueOnce(readPassport)
    .mockRejectedValueOnce(error)
    .mockReturnValueOnce(interrupted.promise)
    .mockResolvedValueOnce({ ...readId, expiry: '2033-03-04' })
    .mockResolvedValueOnce({ ...readId, expiry: '2034-05-06' })
  const save = vi.spyOn(api, 'renewDocument').mockResolvedValue(savedId)
  const user = await openBulkRenewal()
  const pp = file('Passports/G0123.pdf')
  const failed = file('IDs/G0123.jpg')
  const pendingFile = file('IDs/G0456.jpg')
  chooseFolder('passport', [pp])
  chooseFolder('uae_id', [failed, pendingFile])

  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.review') }))
  const dateLabel = new RegExp(i18n.t('expiry.bulk.newDate'))
  fireEvent.change(await screen.findByLabelText(dateLabel), { target: { value: '2031-12-23' } })
  const stop = screen.getByRole('button', { name: i18n.t('expiry.bulk.stop') })
  await user.click(stop)
  expect(scan.mock.calls[2]?.[2]?.aborted).toBe(true)
  const resume = { name: i18n.t('expiry.bulk.resume', { total: 1 }) }
  expect(screen.queryByRole('button', resume)).not.toBeInTheDocument()
  await act(async () => interrupted.resolve(readId))

  const pendingRow = within(screen.getByText('IDs/G0456.jpg').closest('li')!)
  expect(pendingRow.getByText(i18n.t('expiry.bulk.notScanned'))).toBeVisible()
  expect(pendingRow.queryByLabelText(dateLabel)).not.toBeInTheDocument()
  const failedRow = within(screen.getByText('IDs/G0123.jpg').closest('li')!)
  expect(failedRow.getByText(i18n.t(`expiry.bulk.${failure}`))).toBeVisible()
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.confirm', { total: 1 }) }))
  expect(save).toHaveBeenCalledExactlyOnceWith(passport, pp, '2031-12-23', 'passport', 'A102030')

  await user.click(screen.getByRole('button', resume))
  const resumedDate = await pendingRow.findByLabelText(dateLabel)
  expect(resumedDate).toHaveValue('2033-03-04')
  expect(scan.mock.calls.map(([, uploaded]) => uploaded)).toEqual([pp, failed, pendingFile, pendingFile])
  fireEvent.change(resumedDate, { target: { value: '2035-06-07' } })

  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.retryScans', { total: 1 }) }))
  expect(await failedRow.findByLabelText(dateLabel)).toHaveValue('2034-05-06')
  expect(resumedDate).toHaveValue('2035-06-07')
  expect(scan.mock.calls.map(([, uploaded]) => uploaded)).toEqual([pp, failed, pendingFile, pendingFile, failed])
})

it('keeps manual corrections after a failed save and retries only on explicit selection', async () => {
  vi.spyOn(api, 'getExpiry').mockResolvedValue([passport])
  const scan = vi.spyOn(api, 'reviewRenewal').mockResolvedValue({
    expiry: null, passport_no: null, digest: 'review', today: '2026-01-15',
  })
  const save = vi.spyOn(api, 'renewDocument')
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockRejectedValueOnce(new ApiError(409, 'RENEWAL_STALE', 'changed'))
  const user = await openBulkRenewal()
  const pp = file('Passports/G0123.pdf')
  chooseFolder('passport', [pp])
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.review') }))
  const number = new RegExp(i18n.t('expiry.bulk.passportNumber'))
  const expiry = new RegExp(i18n.t('expiry.bulk.newDate'))
  const confirm = { name: i18n.t('expiry.bulk.confirm', { total: 1 }) }
  await user.type(await screen.findByLabelText(number), 'B023456')
  fireEvent.change(screen.getByLabelText(expiry), { target: { value: '2031-12-23' } })
  await user.click(screen.getByRole('checkbox'))
  await user.click(screen.getByRole('button', confirm))
  await screen.findByText(i18n.t('expiry.bulk.saveFailed'))
  expect(screen.getByLabelText(number)).toHaveValue('B023456')
  expect(screen.getByLabelText(expiry)).toHaveValue('2031-12-23')
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  await user.click(screen.getByRole('checkbox'))
  await user.click(screen.getByRole('button', confirm))
  await screen.findByText(i18n.t('expiry.bulk.stale'))
  expect(scan).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenLastCalledWith(passport, pp, '2031-12-23', 'review', 'B023456')
  expect(screen.getByLabelText(number)).toHaveValue('B023456')
  expect(screen.getByRole('checkbox')).toBeDisabled()
})

it('rescans a changed record without automatically approving the replacement details', async () => {
  vi.spyOn(api, 'getExpiry').mockResolvedValue([passport])
  vi.spyOn(api, 'reviewRenewal').mockResolvedValueOnce(readPassport)
    .mockResolvedValueOnce({ ...readPassport, passport_no: 'B123456', digest: 'new-review' })
  const save = vi.spyOn(api, 'renewDocument')
    .mockRejectedValueOnce(new ApiError(409, 'RENEWAL_CHANGED', 'changed'))
    .mockResolvedValueOnce(savedId)
  const user = await openBulkRenewal()
  const pp = file('Passports/G0123.pdf')
  chooseFolder('passport', [pp])
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.review') }))
  const confirm = { name: i18n.t('expiry.bulk.confirm', { total: 1 }) }
  await user.click(await screen.findByRole('button', confirm))
  await user.click(await screen.findByRole('button', { name: i18n.t('expiry.bulk.retryScans', { total: 1 }) }))
  expect(await screen.findByDisplayValue('B123456')).not.toHaveAttribute('readonly')
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  await user.click(screen.getByRole('checkbox'))
  await user.click(screen.getByRole('button', confirm))
  expect(save).toHaveBeenLastCalledWith(passport, pp, '2030-12-14', 'new-review', 'B123456')
})

it('reads a T number, and never a T passport number, from a file name', () => {
  const rows = matchFiles({ passport: ['G0123 T1234567.pdf', 'T-0123.pdf'].map(file), uae_id: [] }, [passport, { ...passport, employee_id: 'T0123' }])
  expect(rows.map((row) => [row.file.name, row.item?.employee_id, row.issue])).toEqual([
    ['G0123 T1234567.pdf', 'G0123', undefined], ['T-0123.pdf', 'T0123', undefined],
  ])
})
