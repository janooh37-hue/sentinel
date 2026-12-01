/**
 * Mobile PWA fit & standalone iPhone geometry — real-browser regression.
 *
 * Follows the exact mocking, CDP safe-area emulation, and teardown conventions of
 * `e2e/mobile-header.spec.ts`. Every `/api/v1` request is stubbed with synthetic data;
 * any unstubbed API request fails the test at teardown.
 *
 * Covers iPhone portrait viewports (375×812, 393×852, 430×932) and landscape (852×393)
 * in English (LTR) and Arabic (RTL), light and dark themes, and Aa24 large text:
 *   - Dynamic `<meta name="theme-color">` matches `--bg` (`#f5f4f1` light, `#0a0e18` dark)
 *     and `color-scheme` follows the active theme.
 *   - Compact `MobileTopBar` (<= 60px excluding `--safe-top`) with canvas-matched background.
 *   - Edge-to-edge `BottomTabBar` flush at `bottom: 0`, full viewport width, carrying
 *     `--safe-bottom` padding and zero horizontal page overflow.
 *   - More sheet (`All tools` / `كل الأدوات`) opens cleanly above the dock and blocks
 *     background scrolling while open.
 *   - Landscape (`852×393`) preserves `--safe-bottom` clearance on `<main id="main-content">`
 *     with zero horizontal overflow.
 *
 * RUN — from the worktree (no backend needed):
 *   pnpm -C frontend exec vite --port 5199 --strictPort --host 127.0.0.1            # terminal A
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:5199 pnpm -C frontend exec playwright test e2e/mobile-pwa-fit.spec.ts
 */
import type { Browser, BrowserContext, Locator, Page, Route } from '@playwright/test'
import { expect as hard, test } from '@playwright/test'

const expect = hard.configure({ soft: true })

test.describe.configure({ timeout: 120_000 })

type Lang = 'en' | 'ar'
type Theme = 'light' | 'dark'

interface Insets {
  top: number
  bottom: number
  left: number
  right: number
}

interface Cell {
  w: number
  h: number
  lang: Lang
  theme: Theme
  aa: number
  insets: Insets
  dpr: number
}

const EPS = 1
const TOPBAR_MAX_CONTENT_HEIGHT = 60

const THEME_TOKENS: Record<Theme, { hex: string; rgb: string }> = {
  light: { hex: '#f5f4f1', rgb: 'rgb(245, 244, 241)' },
  dark: { hex: '#0a0e18', rgb: 'rgb(10, 14, 24)' },
}

const COPY: Record<Lang, { menu: string; more: string; toolsTitle: string }> = {
  en: { menu: 'Menu', more: 'More', toolsTitle: 'All tools' },
  ar: { menu: 'القائمة', more: 'المزيد', toolsTitle: 'كل الأدوات' },
}

const portrait = (top: number, bottom: number): Insets => ({ top, bottom, left: 0, right: 0 })
const landscape = (left: number, right: number, bottom = 21): Insets => ({ top: 0, bottom, left, right })

function cell(w: number, h: number, over: Partial<Cell> = {}): Cell {
  return {
    w,
    h,
    lang: 'en',
    theme: 'light',
    aa: 16,
    insets: w < h ? portrait(59, 34) : landscape(59, 59, 21),
    dpr: 3,
    ...over,
  }
}

// ───────────────────────────── synthetic API ──────────────────────────────

const SESSION_USER = {
  id: 1,
  email: 'synthetic.user@example.invalid',
  employee_id: 'G0000',
  name_en: 'Synthetic Longname Officer',
  name_ar: 'ضابط تجريبي طويل الاسم للاختبار',
  position: 'Records Officer',
  department: 'Records',
  photo_url: null,
  role: 'admin',
  status: 'active',
  is_admin: true,
  is_manager: false,
  has_signature: true,
  idle_lock_seconds: 1800,
  lock_layout: 'band',
}

const CAPS = [
  'books.view',
  'settings.view',
  'dashboard.view',
  'employees.view',
  'services.view',
  'ledger.view',
  'expiry.view',
  'leaves.view',
  'documents.scan',
  'documents.generate',
  'vehicles.view',
  'permits.view',
  'store.view',
  'uniform.view',
  'armory.view',
  'system.admin',
  'users.manage',
]

function stubs(lang: Lang, aa: number, theme: Theme): Record<string, unknown> {
  return {
    '/auth/me': SESSION_USER,
    '/auth/me/capabilities': CAPS,
    '/auth/capabilities': [],
    '/auth/users': [],
    '/system/migration-status': { has_db: true, has_data: true, v3_data_dir_detected: null, last_migration: null },
    '/settings': {
      stamp_style: 'x',
      default_manager_id: null,
      manager_hand_sign_default: false,
      theme,
      language: lang,
      font_scale: aa,
      sig_personnel_path: null,
      sig_admin_path: null,
      legacy_signature_path: null,
      admin_gate_enabled: false,
      sentry_opt_in: false,
      sms_autosend_enabled: false,
      email_signature: '',
      signature_size_mm: 28,
      signature_boldness: 1,
      inmate_reporter_manager_user_id: null,
    },
    '/email/account': null,
    '/notifications/counts': { approvals: 2, leaves: 0, scans: 0, emails: 0, monthly_reviews: 0, monthly_approvals: 0 },
    '/scan-inbox/count': { awaiting_confirmation: 0, unrouted: 0, total: 0 },
    '/ledger/unread-recent': { items: [], total_unread: 0 },
    '/ledger/unread-count': { count: 0 },
    '/ledger/flag-count': { count: 0 },
    '/leaves/awaiting-return/count': { count: 0 },
    '/expiry/summary': { expired: 1, critical: 2, urgent: 3 },
    '/expiry': [],
    '/workforce/access/me': { workforce_access_tier: 'none', scopes: [] },
    '/dashboard/layout': null,
    '/dashboard/summary': {
      totals: {
        employees_active: 142,
        our_staff: 118,
        loaned: 24,
        on_leave_today: 7,
        present_today: 135,
        forms_this_month: 28,
        open_violations_count: 2,
      },
      on_leave_today: [],
      upcoming_leave_ends: [],
      my_records: {
        month: '2026-04',
        from_date: '2026-04-01',
        to_date: '2026-04-30',
        approved: 12,
        pending: 3,
        awaiting_scan: 1,
        returned: 0,
        rejected: 0,
        not_submitted: 2,
        drafts: 4,
        latest_approved: [],
      },
      unread_mail: { count: 5, latest: [] },
      open_violations: { count: 2, latest: [] },
      recent_documents: [],
      recent_ledger: [],
      email_sync: { last_synced_at: null, enabled: false, interval_minutes: 15, incoming_today: 0 },
    },
    '/armory/summary': {
      now_at: '2026-04-15T09:00:00Z',
      missing_firearm_count: 0,
      missing_firearms: [],
      overdue_count: 0,
      overdue: [],
      decision_count: 0,
      due_check_count: 0,
      expired_batch_count: 0,
      expiring_batch_count: 0,
      licences: { missing: 0, expired: 0, expiring: 0, valid: 10 },
      former_open_count: 0,
    },
    '/store/dashboard': {
      expiring_soon_days: 60,
      expired: [],
      expiring_soon: [],
      low_stock: [],
    },
    '/permits/summary': { active: 4, expiring: 1, expired: 0, revoked: 0 },
    '/item-permits/summary': { none: 0, pending: 1, awaiting_scan: 0, approved: 3, returned: 0, rejected: 0 },
    '/inmate-violations/statistics/awaiting-close': { months: [], count: 0 },
    '/notifications/decisions': { items: [], total: 0 },
    '/books/approval-summary': {
      can_view_sent: true,
      available_received_kinds: ['approver'],
      signature: { count: 2, oldest: null },
      review: { count: 0, oldest: null },
      sent: { count: 1, oldest: null },
      returned_count: 0,
      actionable_count: 2,
    },
    '/books/inbox/summary': { unread: 1, received: 2, sent: 1, archived: 0, by_purpose: { action: 1, info: 1, reply: 0, circulate: 0 } },
    '/books/facets': { total: 0, items: [], mine: 0 },
    '/books': { items: [], total: 0 },
    '/books/approval-log': { items: [], total: 0, limit: 50, offset: 0 },
    '/email/draft-templates': { overrides: {}, tokens: {} },
  }
}

interface Harness {
  ctx: BrowserContext
  page: Page
  unmocked: string[]
  cell: Cell
}

interface Rect {
  x: number
  y: number
  r: number
  b: number
  w: number
  h: number
}

const rectOf = (loc: Locator): Promise<Rect> =>
  loc.evaluate((el) => {
    const b = el.getBoundingClientRect()
    return { x: b.x, y: b.y, r: b.right, b: b.bottom, w: b.width, h: b.height }
  })

async function openApp(browser: Browser, c: Cell): Promise<Harness> {
  const ctx = await browser.newContext({
    viewport: { width: c.w, height: c.h },
    deviceScaleFactor: c.dpr,
    isMobile: true,
    hasTouch: true,
    locale: c.lang === 'ar' ? 'ar' : 'en-US',
  })
  const page = await ctx.newPage()
  const unmocked: string[] = []
  const table = stubs(c.lang, c.aa, c.theme)
  await page.route('**/*', (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return route.abort('failed')
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const key = url.pathname.replace('/api/v1', '')
    if (key === '/notifications/stream') {
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: counts\ndata: {}\n\n' })
    }
    if (req.method() === 'GET' && key in table) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(table[key]) })
    }
    unmocked.push(`${req.method()} ${key}`)
    return route.abort('failed')
  })

  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: c.insets })

  await page.addInitScript(
    ([lang, aa, theme]) => {
      localStorage.setItem('i18nextLng', String(lang))
      localStorage.setItem('lang', String(lang))
      localStorage.setItem('gssg.font-scale', String(aa))
      localStorage.setItem('gssg.fontScale', String(aa))
      localStorage.setItem('gssg.theme', String(theme))
    },
    [c.lang, c.aa, c.theme],
  )

  await page.goto('/')
  await page.locator('header').first().waitFor()
  await expect(page.locator('html')).toHaveAttribute('dir', c.lang === 'ar' ? 'rtl' : 'ltr')
  await expect(page.locator('html')).toHaveAttribute('data-theme', c.theme)
  await expect(page.locator('html')).toHaveAttribute('data-font-scale', String(c.aa))
  await page.locator('[data-ptr-scroller]').first().waitFor()
  return { ctx, page, unmocked, cell: c }
}

async function touchDrag(
  h: Harness,
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps = 10,
): Promise<void> {
  const cdp = await h.ctx.newCDPSession(h.page)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }],
    })
    await h.page.waitForTimeout(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await cdp.detach()
  await h.page.waitForTimeout(250)
}

async function expectThemeChrome(page: Page, theme: Theme): Promise<void> {
  const expected = THEME_TOKENS[theme]
  const metaContent = await page.locator('meta[name="theme-color"]').first().getAttribute('content')
  expect(metaContent?.toLowerCase(), `meta[name="theme-color"] matches ${theme} --bg`).toBe(expected.hex)

  const scheme = await page.evaluate(() => ({
    inline: document.documentElement.style.colorScheme,
    computed: getComputedStyle(document.documentElement).colorScheme,
  }))
  expect(
    scheme.inline === theme || scheme.computed.includes(theme),
    `documentElement color-scheme matches ${theme} (inline="${scheme.inline}", computed="${scheme.computed}")`,
  ).toBe(true)
}

async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const info = await page.evaluate(() => ({
    vw: window.innerWidth,
    docSW: document.scrollingElement?.scrollWidth ?? 0,
    scrollX: window.scrollX,
  }))
  expect(info.docSW, `${label}: zero horizontal page overflow (${info.docSW} <= ${info.vw})`).toBeLessThanOrEqual(
    info.vw + EPS,
  )
  expect(info.scrollX, `${label}: page is not scrolled sideways`).toBe(0)
}

// ───────────────────────────── portrait iPhone matrix ─────────────────────

test.describe('portrait iPhone PWA fit: theme-color, compact top bar, edge-to-edge dock, More sheet', () => {
  const PORTRAIT_CELLS: Array<[string, Cell]> = [
    ['375x812 en light', cell(375, 812, { lang: 'en', theme: 'light', insets: portrait(47, 34) })],
    ['375x812 ar dark Aa24', cell(375, 812, { lang: 'ar', theme: 'dark', aa: 24, insets: portrait(47, 34) })],
    ['393x852 en light', cell(393, 852, { lang: 'en', theme: 'light', insets: portrait(59, 34) })],
    ['393x852 ar light', cell(393, 852, { lang: 'ar', theme: 'light', insets: portrait(59, 34) })],
    ['393x852 en dark', cell(393, 852, { lang: 'en', theme: 'dark', insets: portrait(59, 34) })],
    ['430x932 en light', cell(430, 932, { lang: 'en', theme: 'light', insets: portrait(59, 34) })],
    ['430x932 ar dark Aa24', cell(430, 932, { lang: 'ar', theme: 'dark', aa: 24, insets: portrait(59, 34) })],
  ]

  for (const [name, c] of PORTRAIT_CELLS) {
    test(`standalone PWA shell & sheet contract — ${name}`, async ({ browser }) => {
      const h = await openApp(browser, c)
      try {
        const { page } = h
        const copy = COPY[c.lang]

        // 1. Dynamic theme-color + color-scheme sync.
        await expectThemeChrome(page, c.theme)

        // 2. Compact canvas-matched MobileTopBar.
        const topBar = page.locator('header[data-mobile-topbar]')
        await hard(topBar, 'MobileTopBar renders on portrait phone').toBeVisible()
        const topRect = await rectOf(topBar)
        const topContentHeight = topRect.h - c.insets.top
        expect(topRect.y, 'MobileTopBar pinned at top').toBeCloseTo(0, 0)
        expect(topRect.x, 'MobileTopBar spans from left edge').toBeCloseTo(0, 0)
        expect(topRect.r, 'MobileTopBar spans to right edge').toBeCloseTo(c.w, 0)
        expect(
          topContentHeight,
          `MobileTopBar height excluding safe-top <= ${TOPBAR_MAX_CONTENT_HEIGHT}px (got ${Math.round(topContentHeight)}px)`,
        ).toBeLessThanOrEqual(TOPBAR_MAX_CONTENT_HEIGHT + EPS)

        const topBg = await topBar.evaluate((el) => getComputedStyle(el).backgroundColor)
        expect(topBg, `MobileTopBar matches ${c.theme} canvas --bg`).toBe(THEME_TOKENS[c.theme].rgb)

        // 3. Edge-to-edge BottomTabBar flush at bottom: 0 with safe-bottom padding.
        const dock = page.getByRole('navigation', { name: copy.menu, exact: true })
        await hard(dock, 'BottomTabBar renders on portrait phone').toBeVisible()
        const dockRect = await rectOf(dock)
        expect(dockRect.x, 'BottomTabBar flush with left viewport edge').toBeCloseTo(0, 0)
        expect(dockRect.r, 'BottomTabBar flush with right viewport edge').toBeCloseTo(c.w, 0)
        expect(dockRect.b, 'BottomTabBar flush at bottom: 0').toBeCloseTo(c.h, 0)

        const dockPadBottom = await dock.evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom) || 0)
        expect(
          dockPadBottom,
          `BottomTabBar includes safe-bottom padding (>= ${c.insets.bottom}px, got ${dockPadBottom}px)`,
        ).toBeGreaterThanOrEqual(c.insets.bottom - EPS)

        // 4. Zero horizontal page overflow at rest.
        await expectNoHorizontalOverflow(page, `${name} at rest`)

        // 5. More sheet opens cleanly above the dock and blocks background scrolling.
        const scroller = page.locator('[data-ptr-scroller]').first()
        const maxScroll = await scroller.evaluate((el) => el.scrollHeight - el.clientHeight)
        if (maxScroll > 20) {
          await scroller.evaluate((el) => {
            el.scrollTop = 20
          })
        }
        const scrollBefore = await scroller.evaluate((el) => el.scrollTop)

        const moreButton = dock.getByRole('button', { name: copy.more, exact: true })
        await hard(moreButton, 'More button renders in BottomTabBar').toBeVisible()
        await moreButton.tap()

        const moreSheet = page.getByRole('dialog', { name: copy.toolsTitle, exact: true })
        await hard(moreSheet, 'More sheet opens').toBeVisible()
        await moreSheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => undefined))

        const sheetRect = await rectOf(moreSheet)
        expect(sheetRect.x, 'More sheet inside left viewport edge').toBeGreaterThanOrEqual(-EPS)
        expect(sheetRect.r, 'More sheet inside right viewport edge').toBeLessThanOrEqual(c.w + EPS)
        expect(sheetRect.y, 'More sheet inside top viewport edge').toBeGreaterThanOrEqual(-EPS)
        expect(
          sheetRect.b,
          `More sheet anchored above the dock (sheet bottom ${Math.round(sheetRect.b)} <= dock top ${Math.round(dockRect.y)})`,
        ).toBeLessThanOrEqual(dockRect.y + EPS)

        await expectNoHorizontalOverflow(page, `${name} with More sheet open`)

        // Background scroll lock: dragging vertically on the backdrop/sheet must not scroll the page behind it.
        const dragX = Math.round(c.w / 2)
        const dragStartY = Math.max(10, Math.round(sheetRect.y / 2))
        await touchDrag(h, { x: dragX, y: Math.min(c.h - 20, dragStartY + 120) }, { x: dragX, y: dragStartY })
        const scrollDuring = await scroller.evaluate((el) => el.scrollTop)
        expect(scrollDuring, 'Background scroller stays locked while More sheet is open').toBe(scrollBefore)

        // Dismiss via Escape and confirm the sheet closes cleanly.
        await page.keyboard.press('Escape')
        await expect(moreSheet, 'More sheet closes on Escape').toBeHidden()
        expect(h.unmocked).toEqual([])
      } finally {
        await h.ctx.close()
      }
    })
  }
})

// ───────────────────────────── landscape iPhone matrix ────────────────────

test.describe('landscape iPhone PWA fit: --safe-bottom preserved on <main>', () => {
  const LANDSCAPE_CELLS: Array<[string, Cell]> = [
    ['852x393 en light landscape', cell(852, 393, { lang: 'en', theme: 'light', insets: landscape(59, 59, 21) })],
    ['852x393 ar dark landscape', cell(852, 393, { lang: 'ar', theme: 'dark', insets: landscape(59, 59, 21) })],
  ]

  for (const [name, c] of LANDSCAPE_CELLS) {
    test(`landscape safe-bottom & theme contract — ${name}`, async ({ browser }) => {
      const h = await openApp(browser, c)
      try {
        const { page } = h
        await expectThemeChrome(page, c.theme)
        await expectNoHorizontalOverflow(page, name)

        const main = page.locator('main#main-content')
        await hard(main, 'main#main-content renders in landscape').toBeVisible()
        const mainPadBottom = await main.evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom) || 0)
        expect(
          mainPadBottom,
          `landscape <main> preserves --safe-bottom padding (>= ${c.insets.bottom}px, got ${mainPadBottom}px)`,
        ).toBeGreaterThanOrEqual(c.insets.bottom - EPS)

        expect(h.unmocked).toEqual([])
      } finally {
        await h.ctx.close()
      }
    })
  }
})
