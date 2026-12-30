import i18next, { type TFunction } from 'i18next'
import { beforeAll, describe, expect, it } from 'vitest'

import type { EmployeeRead, LeaveListItem } from '@/lib/api'
import ar from '@/locales/ar.json'
import en from '@/locales/en.json'

import { employeeFacts, reportBodyHtml } from './reportDocument'
import { buildReportSections } from './reportData'

let t: TFunction
beforeAll(async () => {
  const i18n = i18next.createInstance()
  await i18n.init({ lng: 'ar', resources: { ar: { translation: ar } }, interpolation: { escapeValue: false } })
  t = i18n.t
})

const leave = (over: Partial<LeaveListItem> = {}): LeaveListItem =>
  ({
    id: 1,
    employee_id: 'G1',
    employee_name_en: 'Salem',
    employee_name_ar: 'سالم',
    employee_duty_unit: 'السرية الخامسة',
    leave_type: 'Sick Leave',
    start_date: '2026-08-13',
    end_date: '2026-08-19',
    days: 7,
    status: 'Approved',
    has_certificate: false,
    created_at: '2026-08-01T00:00:00',
    ...over,
  }) as LeaveListItem

const august = { start: '2026-08-01', end: '2026-08-31' }
const body = (rows: LeaveListItem[], employee: boolean, company?: string): string =>
  reportBodyHtml({
    t,
    lang: 'ar',
    locale: 'ar-AE',
    scope: {
      period: { mode: 'month', month: '2026-08' },
      company,
      employee: employee ? { id: 'G1', name: 'سالم' } : undefined,
      limits: [],
    },
    sections: buildReportSections(rows, { mode: 'month', month: '2026-08' }, { key: 'days', dir: 'desc' }, (r) => r.employee_id, 'ar'),
    rows,
    window: august,
    employee: employee ? { emp: undefined, all: rows, today: '2026-10-14' } : undefined,
  })

const firstParagraph = (html: string): string => /^<p[^>]*>([^<]*)<\/p>/.exec(html)?.[1] ?? ''

describe('employeeFacts', () => {
  it.each([['en', 'Female Staff'], ['ar', 'العنصر النسائي']])('names the female staff unit in %s', async (lang, unit) => {
    const i18n = i18next.createInstance()
    await i18n.init({ lng: lang, resources: { ar: { translation: ar }, en: { translation: en } } })
    const facts = employeeFacts(i18n.t, lang, lang, 'G1', { duty_unit: 'العنصر النسائي' } as EmployeeRead)
    expect(facts.map(([, value]) => value)).toContain(unit)
  })
})

describe('reportBodyHtml', () => {
  it('opens a one-employee report with a sentence naming the employee and the month', () => {
    const intro = firstParagraph(body([leave()], true))
    expect(intro).toContain('سالم (G1)')
    expect(intro).toContain('شهر أغسطس 2026')
    expect(intro).not.toMatch(/[·—]/)
  })

  it('opens a company report with a sentence naming the company', () => {
    const intro = firstParagraph(body([leave()], false, 'السرية الخامسة'))
    expect(intro).toContain('السرية الخامسة')
    expect(intro).toContain('شهر أغسطس 2026')
  })

  it('drops the month roster and duty-location totals for one employee', () => {
    const one = body([leave()], true)
    const many = body([leave()], false)
    expect(one).not.toContain(t('leaves.report.daysByUnit'))
    expect(one.match(/<table/g)).toHaveLength(3) // details, days by type, leaves
    expect(many).toContain(t('leaves.report.daysByUnit'))
  })

  it('shows the return-date column only when a leave in the period has one', () => {
    const returnCol = t('leaves.report.colReturn')
    expect(body([leave()], true)).not.toContain(returnCol)
    const returned = body([leave({ return_date: '2026-08-20' })], true)
    expect(returned).toContain(returnCol)
    expect(returned).toContain('20/08/2026')
  })

  it.each([true, false])('keeps both dated reasons, including zero-day permits (employee: %s)', (employee) => {
    const permit = leave({
      days: 0, end_date: '2026-08-13', leave_type: 'Leave Permit',
      report_papers: [{ document_id: 21, ref: 'HR21', has_pdf: true, permit_reason: 'Clinic <visit>' }],
    })
    const admin = leave({
      id: 2, leave_type: 'Administrative Leave',
      report_papers: [{ document_id: 22, ref: 'HR22', has_pdf: true, permit_reason: 'ظرف عائلي' }],
    })
    const html = body([permit, admin], employee)
    expect(html).toContain(t('leaves.report.colReason'))
    expect(html).toContain('Clinic &lt;visit&gt;')
    expect(html).toContain('ظرف عائلي')
    const sheet = new DOMParser().parseFromString(html, 'text/html')
    const records = [...sheet.querySelectorAll('tbody tr')].filter((r) => /Clinic|ظرف عائلي/.test(r.textContent))
    expect(records).toHaveLength(2)
    expect(records.map((r) => r.querySelector('b')?.textContent).sort()).toEqual(
      [t('leaves.report.permit'), t('leaves.type.Administrative Leave')].sort(),
    )
    expect(body([leave()], employee)).not.toContain(t('leaves.report.colReason'))
    expect(body([permit], employee)).toContain('Clinic &lt;visit&gt;')
    expect(body([permit], employee)).not.toContain(t('leaves.report.daysByUnit'))
    if (!employee) {
      for (const record of records) {
        expect([...record.querySelectorAll('td')].slice(0, 3).map((c) => c.textContent)).toEqual(['1', 'G1', 'سالم'])
      }
    }
  })

  it('escapes stored text so a name cannot inject markup into the filed book', () => {
    const row = leave({ employee_name_en: 'Ann <img src=x onerror=alert(1)> & "Co"', employee_name_ar: null, employee_duty_unit: '<script>' })
    const html = body([row], false)
    expect(html).not.toMatch(/<img|<script/)
    expect(html).toContain('Ann &lt;img src=x onerror=alert(1)&gt; &amp; &quot;Co&quot;')
  })
})
