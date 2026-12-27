/**
 * The attendance printout, verified as paper rather than as DOM.
 *
 * Component tests assert markup, and markup cannot tell you the sheet came out
 * A4 landscape, that a dark-theme operator got black ink, that the largest font
 * scale did not inflate the geometry, or that Arabic bold rendered from a real
 * face instead of a synthesized smear. Those are properties of the printed
 * artifact, so they are checked by printing one and reading the PDF back.
 *
 * The sheet is mounted into the live app document — the real Tailwind build, the
 * real `@media print` block, the bundled fonts, the crest served from `/brand`.
 * No login or seeded database is needed, because the component is handed rows
 * directly.
 *
 * `page.setContent` is deliberately NOT used: it replaces the document without
 * Vite's dev CSS injection, so the sheet renders entirely unstyled and every
 * assertion here would pass vacuously.
 */
import { expect, test } from '@playwright/test'
import type * as PdfJs from 'pdfjs-dist'
import type { Page } from '@playwright/test'
import { inflateSync } from 'node:zlib'

const LANGS = ['en', 'ar'] as const

/** A4 landscape is 297x210mm. PDF units are points; 72pt to the inch. */
const toMm = (points: number): number => Math.round((points / 72) * 25.4)

/**
 * Page sizes and page count, read out of the PDF.
 *
 * Chrome compresses its object streams and `/MediaBox` lives inside them, so
 * every deflate stream is inflated before the search — grepping the raw bytes
 * finds nothing and would make the size assertion vacuously pass.
 */
function pdfPages(pdf: Uint8Array): { sizes: string[]; pages: number } {
  const raw = Buffer.from(pdf).toString('latin1')
  let text = raw
  const stream = /stream\r?\n/g
  let match: RegExpExecArray | null
  while ((match = stream.exec(raw)) !== null) {
    const from = match.index + match[0].length
    const to = raw.indexOf('endstream', from)
    if (to === -1) continue
    try {
      text += inflateSync(Buffer.from(raw.slice(from, to), 'latin1')).toString('latin1')
    } catch {
      // Fonts and images are not deflate streams; nothing to read from them.
    }
  }
  const sizes = [...text.matchAll(/MediaBox\s*\[\s*[\d.]+ [\d.]+ ([\d.]+) ([\d.]+)/g)].map(
    (box) => `${toMm(Number(box[1]))}x${toMm(Number(box[2]))}mm`,
  )
  const counts = [...text.matchAll(/\/Count\s+(\d+)/g)].map((count) => Number(count[1]))
  return {
    sizes: [...new Set(sizes)],
    pages: counts.length > 0 ? Math.max(...counts) : sizes.length,
  }
}

/** A valid thead can still disappear on continuation pages in Chromium. */
async function printedHeaders(page: Page, pdf: Buffer) {
  return page.evaluate(async (base64) => {
    const moduleUrl = '/node_modules/pdfjs-dist/build/pdf.mjs'
    const pdfjs = await import(moduleUrl) as typeof PdfJs
    pdfjs.GlobalWorkerOptions.workerSrc = '/node_modules/pdfjs-dist/build/pdf.worker.min.mjs'
    const loading = pdfjs.getDocument({ data: Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)) })
    try {
      const doc = await loading.promise
      const result = []
      for (let i = 1; i <= doc.numPages; i++) {
        const sheet = await doc.getPage(i)
        const { items } = await sheet.getTextContent()
        const { fnArray } = await sheet.getOperatorList()
        result.push({
          logo: fnArray.includes(pdfjs.OPS.paintImageXObject),
          // Noto Sans Arabic can emit the two dots of ة as an unmapped glyph
          // before the base ە. Recombine the pair before checking the header.
          text: items.map((item) => 'str' in item ? item.str : '').join('')
            .normalize('NFKC').replace(/\s/g, '').replaceAll('\0ە', 'ة'),
        })
      }
      return result
    } finally {
      await loading.destroy()
    }
  }, pdf.toString('base64'))
}

interface MountOptions {
  /** `dark` by default: it is the setting that used to leak onto paper. */
  theme?: 'light' | 'dark'
  /** Reproduces an active shift chip: filtered rows, and the chip beside them. */
  shift?: string | null
  /** Overrides every person, post and unit name — production names run long. */
  names?: { post: string; unit: string; person: string } | null
  /** Snapshot during a single night duty, with an arrival and no confirmed Out. */
  live?: boolean
}

/**
 * Mount the register into the running app and switch the page to print media.
 *
 * The sheet is rendered INSIDE `#root`, where the page really puts it, because
 * the print stylesheet treats that subtree differently from the rest of the
 * document: `#root *` is uncaged with `overflow: visible !important` so a long
 * record is not clipped to one screen. Mounting beside `#root` hid a defect for
 * a release — the register's `truncate` cells lost their clipping in production
 * and long Arabic post names printed on top of the next column and off the
 * paper, while every assertion here passed.
 *
 * The largest font scale is the default for the same reason the dark theme is:
 * both used to reach the paper.
 */
async function mount(
  page: Page,
  lang: string,
  { theme = 'dark', shift = null, names = null, live = false }: MountOptions = {},
): Promise<void> {
  await page.emulateMedia({ media: 'screen' })
  await page.goto('/')
  await page.waitForFunction("!!document.getElementById('root')")

  await page.evaluate(
    async ({ lang, theme, shift, names, live }) => {
      // Dynamic by necessity: this body is serialised and evaluated inside the
      // browser, where the specifiers are resolved by the dev server's module
      // graph. A static import here would be resolved by Node against the test
      // file, which has no `/src/...` and no Vite transform.
      //
      // Vite serves the React deps pre-bundled and CJS-interopped, so
      // `createRoot` is a property of the default export, not a named one —
      // destructuring it yields undefined and the mount fails silently.
      const React = (await import('/@id/react')).default
      const ReactDOM = (await import('/@id/react-dom/client')).default
      const { default: i18n, loadLanguage } = await import('/src/lib/i18n.ts')
      const { AuthContext } = await import('/src/lib/authContext.ts')
      const { AttendancePrintSheet } = await import(
        '/src/pages/employees/attendance/AttendancePrintSheet.tsx'
      )
      const { ROWS } = await import('/src/pages/employees/attendance/printProofRows.ts')
      const { EMPTY_FILTER } = await import('/src/pages/employees/attendance/attendanceModel.ts')

      // Only the language on screen is loaded; a bare switch would print English.
      await loadLanguage(lang as 'en' | 'ar')
      await i18n.changeLanguage(lang)
      document.documentElement.dataset.theme = theme
      document.documentElement.dataset.fontScale = '3'

      // The app's own tree is replaced rather than print-hidden: the sheet has
      // to sit inside `#root` to be under the same print rules as production,
      // and a named `@page` beside any in-flow box costs a blank sheet. The
      // shell's flex chain (App → <main> → AttendancePage) is rebuilt around
      // it because the page is a flex item there: once print uncages its
      // overflow, `min-width: auto` grows it to the sheet's min-content width
      // and the sheet was clipped off the inline-end edge of the paper.
      const root = document.getElementById('root') as HTMLElement
      root.innerHTML =
        '<div class="flex h-screen flex-col"><div class="flex flex-1 overflow-hidden">' +
        '<main id="main-content" class="flex flex-1 overflow-hidden">' +
        '<div class="flex flex-1 flex-col overflow-auto"></div></main></div></div>'
      const host = root.querySelector('main > div') as HTMLElement

      const filtered = shift === null ? ROWS : ROWS.filter((row) => row.shift_code === shift)
      const night = live ? ROWS.find((row) => row.shift_code === 'night') : undefined
      const snapshot = night ? [{
        ...night,
        presence_state: 'on_duty' as const,
        first_punch_at: '2026-08-20T16:55:00Z',
        first_in_at: '2026-08-20T16:55:00Z',
        last_punch_at: '2026-08-20T17:10:00Z',
        final_out_at: null,
        early_exit_minutes: null,
        punch_count: 2,
        late_minutes: 0,
        on_leave: false,
      }] : filtered
      const rows = names
        ? snapshot.map((row) => ({
            ...row,
            duty_post: names.post,
            duty_unit: names.unit,
            name_en: names.person,
            name_ar: names.person,
          }))
        : snapshot
      const user = { name_en: 'A. Alhamadi', name_ar: 'أ. الحمادي', employee_id: 'G9100' }
      ReactDOM.createRoot(host).render(
        React.createElement(
          AuthContext.Provider,
          { value: { user, status: 'authed' } },
          React.createElement(AttendancePrintSheet, {
            rows,
            now: new Date(live ? '2026-08-20T18:00:00Z' : '2026-08-21T04:00:00Z'),
            operationalDate: '2026-08-20',
            shiftCode: shift,
            search: '',
            filter: EMPTY_FILTER,
            company: null,
            totalRows: live ? rows.length : ROWS.length,
          }),
        ),
      )
    },
    { lang, theme, shift, names, live },
  )

  // Hidden on screen is the contract that keeps this off the display.
  await expect(page.locator('.print-attendance')).toBeHidden()
  // A4 landscape is 1123px at 96dpi: the width print lays the sheet out at.
  await page.setViewportSize({ width: 1123, height: 794 })
  await page.emulateMedia({ media: 'print' })
  await expect(page.locator('.print-attendance')).toBeVisible()
  await page.locator('.print-attendance').evaluate(async (sheet) => {
    await Promise.all([...sheet.querySelectorAll('img')].map((image) => image.decode()))
    await document.fonts.ready
  })
}

test.describe('attendance printout', () => {
  for (const lang of LANGS) {
    test(`prints the whole day on A4 landscape in ${lang}`, async ({ page }, testInfo) => {
      await mount(page, lang)

      const printed = await page.evaluate(() => {
        const root = document.querySelector('.print-attendance') as HTMLElement
        const unit = root.querySelector('[data-testid="attendance-print-unit"]') as HTMLElement
        const crests = [...root.querySelectorAll('img')]
        return {
          ink: getComputedStyle(root).color,
          rootFontSize: getComputedStyle(document.documentElement).fontSize,
          unitWeight: getComputedStyle(unit).fontWeight,
          unitFamily: getComputedStyle(unit).fontFamily,
          crests: crests.length,
          brokenCrests: crests.filter((img) => img.naturalWidth === 0).length,
        }
      })

      // Black ink under the dark theme: the sheet re-pins the light token
      // values, so nobody prints near-white text onto white paper.
      expect(printed.ink).toBe('rgb(0, 0, 0)')
      // Pinned despite data-font-scale="3": paper geometry must not depend on
      // a reading-comfort setting.
      expect(printed.rootFontSize).toBe('16px')
      // 700, not 800: only 400/500/700 of Noto Sans Arabic are bundled, so an
      // 800 request has no real Arabic face and the browser fakes one.
      expect(printed.unitWeight).toBe('700')
      // Inter carries no Arabic, and --font-arabic only applies under
      // [dir=rtl]/:lang(ar), which dir="auto" matches neither of.
      expect(printed.unitFamily).toContain('Noto Sans Arabic')
      expect(printed.brokenCrests).toBe(0)
      expect(printed.crests).toBeGreaterThan(0)

      // The original defect: names on paper, shift window nowhere.
      const windows = page.getByTestId('attendance-print-window')
      expect(await windows.count()).toBeGreaterThan(0)

      const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true })
      await testInfo.attach(`register-${lang}.pdf`, { body: pdf, contentType: 'application/pdf' })
      const { sizes, pages } = pdfPages(pdf)
      expect(sizes).toEqual(['297x210mm'])
      expect(pages).toBeGreaterThan(1)
      expect(pages).toBeLessThanOrEqual(5)
      const sheets = await printedHeaders(page, pdf)
      expect(sheets).toHaveLength(pages)
      for (const sheet of sheets) {
        expect(sheet.logo).toBe(true)
        expect(sheet.text).toMatch(/13:00–21:00|21:00–05:00/)
        // Some Chromium versions emit RTL glyphs in visual order.
        const header = lang === 'ar' ? 'المدة' : 'Total'
        expect(sheet.text.includes(header) || (lang === 'ar' && sheet.text.includes([...header].reverse().join('')))).toBe(true)
      }
      const logo = await page.getByAltText('PROTECT').first().boundingBox()
      expect(logo?.x).toBeLessThan(50)
      const title = await page.getByRole('heading').first().boundingBox()
      expect(Math.abs(title!.x + title!.width / 2 - 1123 / 2)).toBeLessThan(2)
      await expect(page.getByTestId('attendance-print-person')).toHaveCount(75)
    })
  }

  test(`prints a labeled live total without guessing Out`, async ({ page }) => {
    await mount(page, 'en', { live: true })
    const paper = page.locator('.print-attendance')
    for (const label of ['In', 'Out', 'Total']) {
      await expect(paper.getByText(label, { exact: true })).toBeVisible()
    }

    const row = paper.getByRole('row').filter({ hasText: '20:55' })
    const out = row.getByRole('cell').nth(5)
    await expect(row.getByText('20:55', { exact: true })).toBeVisible()
    await expect(out).toHaveText('—')
    await expect(row.getByText('01:05', { exact: true })).toBeVisible()
    await expect(row.getByText('Live', { exact: true })).toBeVisible()
    await expect(row.getByText('21:10', { exact: true })).toHaveCount(0)
  })

  test('the roster repeats its crest and stamp on every sheet', async ({ page }) => {
    await mount(page, 'en')

    // Repeating groups only matter once the table breaks, so assert it does.
    const { pages } = pdfPages(await page.pdf({ preferCSSPageSize: true, printBackground: true }))
    expect(pages).toBeGreaterThan(1)

    // A table header/footer group is the one thing a browser repeats across the
    // fragments of a broken table, which is why the masthead lives in `thead`
    // and the provenance in `tfoot` rather than above and below the table.
    const shifts = page.locator('.print-attendance table')
    await expect(shifts).toHaveCount(2)
    for (const shift of await shifts.all()) {
      await expect(shift.locator('thead img')).toHaveCount(1)
      await expect(shift.locator('thead').getByTestId('attendance-print-window')).toBeVisible()
      await expect(shift.locator('tfoot').getByTestId('attendance-print-stamp')).toBeVisible()
      await expect(shift.getByRole('columnheader', { name: 'Total' })).toBeVisible()
    }

    // Total time replaced the scheduled window column; the window moved to the
    // shift band, which is why it is still on the sheet.
    await expect(page.getByRole('columnheader', { name: 'Window' })).toHaveCount(0)
    await expect(page.getByTestId('attendance-print-window').first()).toBeVisible()
  })

  test('a clock range beside Arabic keeps its order', async ({ page }) => {
    await mount(page, 'ar')

    // Unisolated, the bidi algorithm prints "الظهيرة 13:00 – 21:00" as
    // "21:00 – 13:00" — the defect `.isolate-bidi` exists to prevent.
    const windows = page.getByTestId('attendance-print-window')
    await expect(windows.first()).toHaveText('13:00 – 21:00')
    await expect(windows.nth(1)).toHaveText('21:00 – 05:00')
  })

  /**
   * Save as PDF has no API: the dialog takes its suggested filename from
   * `document.title` and nothing else, so the register renames the tab for the
   * life of the dialog and puts it back after. Chromium's dialog cannot be
   * opened from a test and `page.pdf()` fires neither lifecycle event, so the
   * events the browser fires around it are dispatched here instead — on the
   * real bundle, in a real browser.
   */
  test('save as pdf is suggested an Arabic name for the report', async ({ page }) => {
    // The English UI, deliberately: the sheet is filed in an Arabic registry
    // whichever language the operator is reading the screen in.
    await mount(page, 'en', { shift: 'noon' })
    const before = await page.title()

    const named = await page.evaluate(() => {
      window.dispatchEvent(new Event('beforeprint'))
      const suggested = document.title
      window.dispatchEvent(new Event('afterprint'))
      return { suggested, after: document.title }
    })

    // نوع الكشف_مكان العمل_اليوم_الوردية_التاريخ — 20 Aug 2026 is a Thursday,
    // and the noon company on it is السرية الرابعة.
    expect(named.suggested).toBe('سجل الحضور والانصراف بالبصمة_السرية الرابعة_الخميس_مسائية_20-08-2026')
    expect(named.after).toBe(before)
  })

  /**
   * The defect this file's mount position exists to catch: production posts run
   * to «فرع الأمن والحراسة - مسؤول وحدة الأمن الداخلي», the register fits them
   * inside fixed column widths, and the print stylesheet's
   * uncaging of `#root *` took that clipping away — the post printed on top of
   * the shift name and the outermost column ran off the left edge of the paper.
   */
  const LONG = {
    post: 'فرع الأمن والحراسة - مسؤول وحدة الأمن الداخلي',
    unit: 'الدوام الرسمي',
    person: 'محمد راشد سعيد خلفان المنصوري',
  }

  for (const lang of LANGS) {
    test(`long production names stay inside the printed page in ${lang}`, async ({ page }) => {
      await mount(page, lang, { names: LONG })

      const printed = await page.evaluate(() => {
        const root = document.querySelector('.print-attendance') as HTMLElement
        const box = root.getBoundingClientRect()
        const style = getComputedStyle(root)
        // The side margins are padding on the sheet, so the paper's safe area is
        // the content box, not the border box — measured on the paper (the
        // viewport), because a sheet wider than the paper carries its children
        // off the edge with it.
        const start = Math.max(box.left, 0) + parseFloat(style.paddingLeft)
        const end = Math.min(box.right, window.innerWidth) - parseFloat(style.paddingRight)
        const spill: string[] = []
        for (const el of root.querySelectorAll('*')) {
          const r = el.getBoundingClientRect()
          if (r.width === 0 && r.height === 0) continue
          if (r.left < start - 0.5 || r.right > end + 0.5) {
            spill.push(`${el.tagName} "${(el.textContent ?? '').trim().slice(0, 24)}"`)
          }
        }

        const cells = [...root.querySelectorAll('td')]
        const leaking = cells.filter((cell) => cell.scrollWidth > cell.clientWidth + 1)
          .map((cell) => cell.textContent)
        return { spill, cells: cells.length, leaking }
      })

      expect(printed.spill, `boxes outside the printable width: ${printed.spill.join(' | ')}`).toEqual([])
      // Guards the assertion below against passing because nothing was measured.
      expect(printed.cells).toBeGreaterThan(0)
      expect(printed.leaking, `overflowing cells: ${printed.leaking.join(' | ')}`).toEqual([])
    })
  }
})
