/**
 * The permits register on paper.
 *
 * Reviewers find a permit's access level by colour, so the zones must keep their green, red
 * and blue ink however the screen is themed. The page is the real one, printed from its own
 * Print button; every API answer is synthetic.
 */
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

const GREEN = 'rgb(4, 120, 87)'
const RED = 'rgb(220, 38, 38)'
const BLUE = 'rgb(29, 78, 216)'

const person = (id: number) => ({
  id, name: id % 2 ? 'موظف تجريبي للطباعة' : 'Sample Person With A Long Name', uae_id: `784-1990-${1000000 + id}-1`,
  nationality: 'مصر', role: 'فني كهرباء', has_id_doc: true, removed_at: null, created_at: '2026-12-01T08:00:00Z',
})
const vehicle = (id: number) => ({
  id, plate_no: `${12340 + id}`, plate_emirate: 'أبوظبي', plate_category: '17', traffic_no: `10${id}`, make_model: 'تويوتا هايلكس',
  colour: 'أبيض', reg_expiry: '2027-03-14', vehicle_type: null, driver_name: null, has_license_doc: true, removed_at: null,
  created_at: '2026-12-01T08:00:00Z',
})
const permit = (id: number, company: string, access: object, people: number, vehicles: number) => ({
  id, permit_no: `PMT-000${id}`, company, zones: ['green', 'red', 'work_residence'], access_areas: access,
  start_date: '2026-12-01', validity: { value: 1, unit: 'month' }, end_date: '2026-12-31', status: 'active',
  created_at: '2026-12-01T08:00:00Z', derived_status: 'active', duration_days: 31, days_remaining: 9, purpose: 'صيانة',
  people_count: people, vehicle_count: vehicles, has_document: false,
  people: Array.from({ length: people }, (_, i) => person(i + 1)),
  vehicles: Array.from({ length: vehicles }, (_, i) => vehicle(i + 1)),
})
const PERMITS = [
  { ...permit(1, 'شركة تجريبية للمقاولات', { al_wathba_1: ['green'], al_wathba_2: ['red'], work_residence: false }, 5, 5), approval_state: 'pending' },
  { ...permit(2, 'Sample Contracting', { al_wathba_1: ['red'], al_wathba_2: [], work_residence: true }, 2, 1), letter_missing: true },
]

const ANSWERS: Record<string, unknown> = {
  '/auth/me': {
    id: 42, email: 'print@example.invalid', employee_id: null, name_en: 'Print Fixture', name_ar: 'اختبار الطباعة',
    position: null, department: null, photo_url: null, role: 'operator', status: 'active', is_admin: false,
    is_manager: false, has_signature: false, idle_lock_seconds: 3600, lock_layout: 'band',
  },
  '/auth/me/capabilities': ['permits.view', 'permits.edit'],
  '/auth/capabilities': [],
  '/system/migration-status': { has_db: true, has_data: true, v3_data_dir_detected: null, last_migration: null },
  '/notifications/counts': { approvals: 0, leaves: 0, scans: 0, emails: 0, monthly_reviews: 0, monthly_approvals: 0 },
  '/permits/summary': {
    active: 2, upcoming: 0, expiring: 0, expired: 0, revoked: 0, attention: 0, pending: 0,
    people_active: 7, people_green: 5, people_red: 7, people_work_residence: 2,
  },
  '/permits': { items: PERMITS, total: PERMITS.length, limit: 500, offset: 0 },
  '/permits/detailed': PERMITS,
}

/** Print from the page's own button and leave the printed register in place to be measured. */
async function printRegister(page: Page, theme: 'light' | 'dark', lang: 'en' | 'ar'): Promise<void> {
  await page.route('**/api/v1/**', async (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname).replace('/api/v1', '')
    const known = path in ANSWERS
    await route.fulfill({
      status: known ? 200 : 404,
      contentType: 'application/json',
      body: JSON.stringify(known ? ANSWERS[path] : { error: { code: 'NOT_FOUND', message: path } }),
    })
  })
  await page.addInitScript(
    ([chosenTheme, chosenLang]) => {
      localStorage.setItem('gssg.theme', chosenTheme)
      localStorage.setItem('gssg.lang', chosenLang)
      // The page unmounts the register as soon as print() returns.
      window.print = () => {
        const paper = document.querySelector('.print-register')
        const kept = paper?.cloneNode(true) as HTMLElement
        kept.dataset.printed = ''
        paper?.parentElement?.append(kept)
      }
    },
    [theme, lang] as const,
  )
  await page.goto('/permits')
  await page.getByRole('button', { name: lang === 'ar' ? /^طباعة/ : /^Print/ }).first().click()
  await page.locator('[data-printed]').waitFor({ state: 'attached' })
  await expect(page.locator('.print-register')).toHaveCount(1) // the kept copy, once the page's own is gone
  await page.emulateMedia({ media: 'print' })
}

for (const theme of ['light', 'dark'] as const) {
  for (const lang of ['en', 'ar'] as const) {
    test(`the register keeps its zone colours on one sheet (${theme}, ${lang})`, async ({ page }) => {
      await printRegister(page, theme, lang)
      await expect(page.locator('.print-register section')).toContainText(
        Array(2).fill(lang === 'ar' ? 'غير معتمد بعد' : 'Not approved yet'),
      )
      const inks = await page.locator('.print-register section').evaluateAll((permits) =>
        permits.map((one) =>
          [...one.querySelectorAll('.text-success, .text-destructive, .text-info')].map((badge) => getComputedStyle(badge).color)),
      )
      expect(inks).toEqual([[GREEN, RED], [RED, BLUE]])
      // A dark scheme would paint the sheet's margins black.
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('light')

      const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true, path: test.info().outputPath('register.pdf') })
      expect(pdf.toString('latin1').match(/\/Type\s*\/Page\b/g)).toHaveLength(1)
    })
  }
}
