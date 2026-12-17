import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import { api, ApiError, type ExpiryItem } from '@/lib/api'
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
  const scan = vi.spyOn(api, 'reviewRenewal').mockImplementation(async item => ({
    expiry: item === passport ? '2030-12-14' : null, today: '2026-01-15', digest: item.doc_type,
    passport_no: item === passport ? 'A102030' : null,
  }))
  const save = vi.spyOn(api, 'renewDocument').mockResolvedValue({
    kind: 'uae_id', filename: 'id.jpg', modified: '2026-01-15', is_pdf: false, size_bytes: 12,
  })
  const user = userEvent.setup()
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ExpiryPage /></MemoryRouter></QueryClientProvider>)
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.title') }))
  const [p, u] = document.querySelectorAll('input[type=file][webkitdirectory]')
  const pp = file('Passports/G0123/renewed.pdf')
  const eid = file('IDs/٠١٢٣.jpg')
  fireEvent.change(p!, { target: { files: [pp, file('Passports/unrelated.pdf')] } })
  fireEvent.change(u!, { target: { files: [eid] } })
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.review') }))
  const dates = await screen.findAllByLabelText(new RegExp(i18n.t('expiry.bulk.newDate')))
  expect(dates[0]).toHaveValue('2030-12-14')
  expect(scan.mock.calls.map(([item, f]) => [item.doc_type, f.name])).toEqual([['passport', pp.name], ['uae_id', eid.name]])
  expect(save).not.toHaveBeenCalled()
  await user.click(screen.getAllByRole('checkbox')[0]!)
  fireEvent.change(dates[1]!, { target: { value: '2026-01-15' } })
  expect(screen.getByRole('button', { name: i18n.t('expiry.bulk.confirm', { total: 0 }) })).toBeDisabled()
  fireEvent.change(dates[1]!, { target: { value: '2031-12-23' } })
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.confirm', { total: 1 }) }))
  expect(await screen.findByRole('status')).toHaveTextContent(i18n.t('expiry.bulk.summary', { saved: 1, remaining: 2 }))
  expect(save).toHaveBeenCalledExactlyOnceWith(id, eid, '2031-12-23', 'uae_id', null)
  const number = screen.getByLabelText(new RegExp(i18n.t('expiry.bulk.passportNumber')))
  expect(number).toHaveValue('A102030')
  await user.clear(number)
  expect(screen.getByRole('checkbox')).toBeDisabled()
  await user.type(number, 'b٠٢٣٤٥٦')
  expect(screen.getByRole('checkbox')).toBeChecked()
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.confirm', { total: 1 }) }))
  expect(save).toHaveBeenLastCalledWith(passport, pp, '2030-12-14', 'passport', 'B023456')
})

it('keeps manual corrections after a failed save and retries only on explicit selection', async () => {
  vi.spyOn(api, 'getExpiry').mockResolvedValue([passport])
  const scan = vi.spyOn(api, 'reviewRenewal').mockResolvedValue({
    expiry: null, passport_no: null, digest: 'review', today: '2026-01-15',
  })
  const save = vi.spyOn(api, 'renewDocument')
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockRejectedValueOnce(new ApiError(409, 'RENEWAL_STALE', 'changed'))
  const user = userEvent.setup()
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ExpiryPage /></MemoryRouter></QueryClientProvider>)
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.title') }))
  const pp = file('Passports/G0123.pdf')
  fireEvent.change(document.querySelector('input[webkitdirectory]')!, { target: { files: [pp] } })
  await user.click(screen.getByRole('button', { name: i18n.t('expiry.bulk.review') }))
  const number = new RegExp(i18n.t('expiry.bulk.passportNumber'))
  const expiry = new RegExp(i18n.t('expiry.bulk.newDate'))
  const confirm = { name: i18n.t('expiry.bulk.confirm', { total: 1 }) }
  await user.type(await screen.findByLabelText(number), 'B023456')
  fireEvent.change(screen.getByLabelText(expiry), { target: { value: '2031-12-23' } })
  await user.click(screen.getByRole('button', confirm))
  await screen.findByText(i18n.t('expiry.bulk.saveFailed'))
  expect(screen.getByLabelText(number)).toHaveValue('B023456')
  expect(screen.getByLabelText(expiry)).toHaveValue('2031-12-23')
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  await user.click(screen.getByRole('checkbox'))
  await user.click(screen.getByRole('button', confirm))
  await screen.findByText(i18n.t('expiry.bulk.changed'))
  expect(scan).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenLastCalledWith(passport, pp, '2031-12-23', 'review', 'B023456')
  expect(screen.getByLabelText(number)).toHaveValue('B023456')
  expect(screen.getByRole('checkbox')).toBeDisabled()
})
