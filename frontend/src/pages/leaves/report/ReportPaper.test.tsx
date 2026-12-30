import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import type { LeaveListItem } from '@/lib/api'
import '@/lib/i18n'

import { ReportPaper } from './ReportPaper'
import { buildReportSections } from './reportData'

vi.mock('@/lib/useStationery', () => ({ useStationery: () => ({ id: 'gssg', name: 'GSSG', logo: { src: '/logo.png' } }) }))

it('names the female staff unit in the roster and the unit totals', () => {
  const row = {
    id: 1, employee_id: 'G1', employee_name_en: 'Noura', employee_name_ar: 'نورة', employee_duty_unit: 'العنصر النسائي',
    leave_type: 'Sick Leave', start_date: '2026-08-13', end_date: '2026-08-19', days: 7, status: 'Approved',
    has_certificate: false, created_at: '2026-08-01T00:00:00',
  } as LeaveListItem
  const sections = buildReportSections([row], { mode: 'month', month: '2026-08' }, { key: 'days', dir: 'desc' }, (r) => r.employee_id, 'en')
  render(<ReportPaper sections={sections} title="" facts={[]} emptyHeading="" today="2026-09-01" signatures={false} />)
  expect(screen.getAllByText('Female Staff')).toHaveLength(2)
})
