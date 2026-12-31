import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'

import { api, type TodayRead } from '@/lib/api'
import i18n from '@/lib/i18n'
import { isoDate } from '@/pages/today/todayItems'
import { TodayWidget } from './TodayWidget'

const day = (offset: number) => {
  const d = new Date()
  d.setDate(d.getDate() + offset)
  return isoDate(d)
}
const show = (data: TodayRead) => {
  vi.spyOn(api, 'getToday').mockResolvedValue(data)
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <TodayWidget tier="list" rows={6} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}
const reminder = (id: number, text: string, date: string) => ({
  id, text, due_date: date, effective_date: date, created_at: `${date}T08:00:00Z`,
})

beforeEach(async () => {
  vi.restoreAllMocks()
  await i18n.changeLanguage('en')
})

it('lists the most urgent first, links to the work and leaves out what is far away', async () => {
  show({
    sources: [
      { key: 'sign', ok: true, items: [{ id: 'sign:pending', kind: 'sign', title: '', link: '/books/approvals', sort_date: day(0), count: 3 }] },
    ],
    reminders: [reminder(1, 'Call the clinic', day(-1)), reminder(2, 'Next month', day(30))],
  })
  const links = (await screen.findAllByRole('listitem')).map((row) => row.querySelector('a')!)
  expect(links.map((a) => a.getAttribute('href'))).toEqual(['/today', '/books/approvals'])
  expect(links[0]).toHaveTextContent(/Call the clinic.*Late/)
  expect(screen.queryByText('Next month')).not.toBeInTheDocument()
})

it('says when one source failed instead of looking finished', async () => {
  show({ sources: [{ key: 'scans', ok: false, items: [] }], reminders: [] })
  expect(await screen.findByRole('alert')).toBeInTheDocument()
})
