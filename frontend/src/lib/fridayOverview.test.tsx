import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

import ar from '@/locales/ar.json'
import { FridayRosterReminder } from '@/pages/dashboard/FridayRosterReminder'
import { EmployeeFridayDuty } from '@/pages/employees/EmployeeFridayDuty'
import { TimesheetFridayDuty } from '@/pages/timesheet/TimesheetFridayDuty'

import { useFridayOverview, type FridayOverview, type FridaySchedule } from './fridayOverview'

const access = vi.hoisted(() => ({ manage: true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: () => access.manage }),
}))

const FRIDAY = '2027-01-01'
const NEXT_FRIDAY = '2027-01-08'
const THURSDAY = '2026-12-31'
const EMPLOYEE = 'SYN-1'
const OTHER_EMPLOYEE = 'SYN-2'
const copy = (key: string) => i18n.t(`fridayContext.${key}`)

function week(day: string, state: FridayOverview['weeks'][number]['state'] = 'proposal') {
  return { day, state, group: 'A' as const, revision: 1, working: 1, annual: 0, holiday: false, recording: false, saved_by: null, saved_at: null }
}

function assignment(day: string, status: FridaySchedule['status'], overrides: Partial<FridaySchedule> = {}): FridaySchedule {
  return { day, status, employee_id: EMPLOYEE, cover: false, post: 'Synthetic office', finalized: false, ...overrides }
}

function overview(weeks: FridayOverview['weeks'], assignments: FridaySchedule[] = []): FridayOverview {
  return { today: THURSDAY, upcoming: FRIDAY, weeks, assignments }
}

function harness(view: ReactElement, data: FridayOverview) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(data))
  vi.stubGlobal('fetch', fetch)
  render(<QueryClientProvider client={client}><MemoryRouter>{view}</MemoryRouter></QueryClientProvider>)
  return { client, fetch }
}

afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  access.manage = true
  document.documentElement.removeAttribute('dir')
  await i18n.changeLanguage('en')
})

it('links Thursday to the exact Friday even across a year boundary and clears when that roster is finalized', async () => {
  const { client, fetch } = harness(<FridayRosterReminder today={THURSDAY} />, overview([week(FRIDAY, 'draft')]))
  const link = await screen.findByRole('link', { name: new RegExp(copy('reminder')) })
  expect(link).toHaveAttribute('href', `/friday-duty?day=${FRIDAY}`)
  expect(fetch).toHaveBeenCalledWith(`/api/v1/friday-duty/overview?start=${FRIDAY}&end=${FRIDAY}`, expect.objectContaining({ method: 'GET' }))

  fetch.mockResolvedValueOnce(Response.json(overview([week(FRIDAY, 'final')])))
  await act(async () => client.invalidateQueries({ queryKey: ['friday-duty'] }))
  await waitFor(() => expect(link).not.toBeInTheDocument())
})

it('does not query for a reminder on Friday', () => {
  const { fetch } = harness(<FridayRosterReminder today={FRIDAY} />, overview([week(FRIDAY)]))
  expect(screen.queryByRole('link')).not.toBeInTheDocument()
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps the employee schedule personal and differentiates a planned rest day from recent finalized cover', async () => {
  const past = '2026-12-25'
  harness(<EmployeeFridayDuty employeeId={EMPLOYEE} />, overview([week(FRIDAY), week(past, 'final')], [
    assignment(past, 'work', { cover: true, finalized: true }),
    assignment(FRIDAY, 'rest'),
    assignment(FRIDAY, 'work', { employee_id: OTHER_EMPLOYEE }),
  ]))
  const section = await screen.findByRole('region', { name: copy('title') })
  const rest = within(section).getByText(copy('status.rest')).closest('a')
  const cover = within(section).getByText(copy('cover')).closest('a')
  expect(rest).toHaveAttribute('href', `/friday-duty?day=${FRIDAY}`)
  expect(rest).toHaveTextContent(copy('notFinalized'))
  expect(cover).toHaveAttribute('href', `/friday-duty?day=${past}`)
  expect(cover).not.toHaveTextContent(copy('notFinalized'))
  expect(within(section).queryByText(copy('status.work'))).not.toBeInTheDocument()
})

it('keeps manage and view overview caches separate and evicts a cached manager overview for view consumers', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const manageKey = ['friday-duty', 'overview', FRIDAY, FRIDAY, 'manage'] as const
  client.setQueryData(manageKey, overview([week(FRIDAY, 'draft')], [assignment(FRIDAY, 'work')]))
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
    Response.json(overview([week(FRIDAY, 'final')], [assignment(FRIDAY, 'work', { finalized: true })])),
  )
  vi.stubGlobal('fetch', fetch)
  access.manage = false
  function Probe() {
    const query = useFridayOverview(true, FRIDAY, FRIDAY)
    return <p>{query.data ? `${query.data.weeks[0].state}:${query.data.assignments[0]?.finalized}` : 'loading'}</p>
  }
  render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>)
  expect(screen.getByText('loading')).toBeInTheDocument()
  await waitFor(() => expect(client.getQueryData(manageKey)).toBeUndefined())
  expect(await screen.findByText('final:true')).toBeVisible()
  expect(fetch).toHaveBeenCalledWith(`/api/v1/friday-duty/overview?start=${FRIDAY}&end=${FRIDAY}`, expect.objectContaining({ method: 'GET' }))
})

describe.each(['en', 'ar'])('Timesheet schedule (%s)', (language) => {
  it('links the selected Friday and shows work and rest without touching attendance or payroll', async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage(language)
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr'
    const user = userEvent.setup()
    const rowsById = new Map([[EMPLOYEE, { name_en: 'Synthetic workbook worker' }], [OTHER_EMPLOYEE, { name_en: 'Synthetic workbook rest' }]])
    const { fetch } = harness(<TimesheetFridayDuty year={2027} month={1} daysInMonth={31} preferredDay={8} rowsById={rowsById} />, overview([
      week(FRIDAY, 'final'), week(NEXT_FRIDAY),
    ], [
      assignment(FRIDAY, 'work', { finalized: true }),
      assignment(FRIDAY, 'rest', { employee_id: OTHER_EMPLOYEE, finalized: true }),
      assignment(FRIDAY, 'work', { employee_id: 'OTHER-SHEET', finalized: true }),
      assignment(NEXT_FRIDAY, 'off'),
    ]))
    expect(fetch).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: copy('title') }))
    const dialog = within(await screen.findByRole('dialog', { name: copy('title') }))
    expect(dialog.getByText(copy('timesheetScheduleOnly'))).toBeInTheDocument()
    await dialog.findByText(copy('status.off'))
    expect(dialog.getByRole('link', { name: copy('openRoster') })).toHaveAttribute('href', `/friday-duty?day=${NEXT_FRIDAY}`)
    expect(dialog.queryByText(copy('status.rest'))).not.toBeInTheDocument()

    await user.selectOptions(dialog.getByRole('combobox', { name: copy('day') }), FRIDAY)
    expect(dialog.getByRole('link', { name: copy('openRoster') })).toHaveAttribute('href', `/friday-duty?day=${FRIDAY}`)
    expect(dialog.getByText(copy('status.work'))).toBeInTheDocument()
    expect(dialog.getByText(copy('status.rest'))).toBeInTheDocument()
    expect(dialog.queryByText('OTHER-SHEET')).not.toBeInTheDocument()
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/v1/friday-duty/overview?start=2027-01-01&end=2027-01-31', expect.objectContaining({ method: 'GET' }))
  })
})
