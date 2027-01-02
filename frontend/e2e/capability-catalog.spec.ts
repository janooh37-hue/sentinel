/**
 * Permissions through the real browser, cookie sessions, API and a synthetic database:
 * what an administrator can open, and what someone without access sees instead.
 */

import type { Browser, BrowserContext, Cookie, Page } from '@playwright/test'
import { expect, request, test } from '@playwright/test'

const DAY = '2026-08-19'
const ATTENDANCE = `/employees/attendance?date=${DAY}&shift=morning`
const CATALOG_PATH = '/api/v1/auth/capabilities'
const DESKTOP = { width: 1280, height: 900 }
const MOBILE = { width: 375, height: 812 }

type Locale = 'en' | 'ar'
type Persona = 'admin' | 'operator'

const ACCOUNTS: Record<Persona, { email: string; password: string }> = {
  admin: { email: 'admin@preview.local', password: 'preview-admin-pw' },
  operator: { email: 'operator@preview.local', password: 'preview-operator-pw' },
}

const COPY = {
  en: {
    dir: 'ltr',
    permissionStudio: 'Permissions studio',
    unavailable: "This page isn't available",
    pages: 'Your pages',
    records: 'Records',
    faq: 'Why isn’t a page available?',
    refusal: /permission|access/i,
  },
  ar: {
    dir: 'rtl',
    permissionStudio: 'استوديو الصلاحيات',
    unavailable: 'هذه الصفحة غير متاحة',
    pages: 'صفحاتك',
    records: 'المستندات',
    faq: 'لماذا لا تتوفر إحدى الصفحات؟',
    refusal: /صلاحية|إذن|الوصول/,
  },
} as const

const cookies = {} as Record<Persona, Cookie[]>

test.beforeAll(async ({ baseURL }) => {
  for (const persona of ['admin', 'operator'] as const) {
    const context = await request.newContext({ baseURL })
    const login = await context.post('/api/v1/auth/login', { data: ACCOUNTS[persona] })
    expect(login.status(), `${ACCOUNTS[persona].email} must authenticate`).toBe(200)
    cookies[persona] = (await context.storageState()).cookies as Cookie[]
    await context.dispose()
  }
})

async function openAs(
  browser: Browser,
  baseURL: string | undefined,
  persona: Persona,
  locale: Locale,
  viewport = DESKTOP,
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ baseURL, viewport })
  await context.addCookies(cookies[persona])
  await context.addInitScript((lang) => window.localStorage.setItem('gssg.lang', lang), locale)
  const page = await context.newPage()
  const errors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`${message.text()} @ ${message.location().url}`)
  })
  return { context, page, errors }
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow, 'the page must not scroll sideways').toBeLessThanOrEqual(1)
}

async function expectUnavailable(page: Page, locale: Locale): Promise<void> {
  const copy = COPY[locale]
  await expect(page.locator('html')).toHaveAttribute('dir', copy.dir)
  await expect(page.getByRole('heading', { level: 1, name: copy.unavailable })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText(copy.faq, { exact: true })).toBeVisible()
  await expect(page.locator('#main-content header')).not.toContainText(copy.refusal)
  await expectNoHorizontalOverflow(page)
}

for (const { name, locale, viewport } of [
  { name: 'en-1280', locale: 'en', viewport: DESKTOP },
  { name: 'en-375', locale: 'en', viewport: MOBILE },
  { name: 'ar-1280', locale: 'ar', viewport: DESKTOP },
  { name: 'ar-375', locale: 'ar', viewport: MOBILE },
] as const) {
  test(`an administrator opens the permissions page at ${name}`, async ({ browser, baseURL }) => {
    const { context, page, errors } = await openAs(browser, baseURL, 'admin', locale, viewport)
    try {
      await page.goto('/permissions')
      await expect(page.getByRole('heading', { name: COPY[locale].permissionStudio })).toBeVisible({ timeout: 20_000 })
      await expect(page.locator('html')).toHaveAttribute('dir', COPY[locale].dir)
      await expectNoHorizontalOverflow(page)
      expect(errors).toEqual([])
    } finally {
      await context.close()
    }
  })

  test(`someone without access gets help instead of the page at ${name}`, async ({ browser, baseURL }) => {
    const { context, page, errors } = await openAs(browser, baseURL, 'operator', locale, viewport)
    try {
      await page.goto(ATTENDANCE)
      await expectUnavailable(page, locale)
      await expect(page.getByTestId('attendance-register-unit')).toHaveCount(0)

      // A page they cannot open reads exactly like an address that does not exist.
      await page.goto('/permissions')
      await expectUnavailable(page, locale)
      await expect(page.getByRole('navigation', { name: COPY[locale].pages })).toBeVisible()
      const closed = await page.locator('#main-content').innerText()
      await page.goto('/no-such-page')
      await expectUnavailable(page, locale)
      // The reader's own pages are listed once their permissions have arrived.
      await expect.poll(() => page.locator('#main-content').innerText()).toBe(closed)

      // An ordinary operator may not start a General Book, so the form never opens.
      await page.goto('/services/general_book')
      await expectUnavailable(page, locale)
      await page.goto('/services/no-such-form')
      await expectUnavailable(page, locale)

      await page.getByRole('navigation', { name: COPY[locale].pages })
        .getByRole('link', { name: COPY[locale].records, exact: true }).click()
      await expect(page).toHaveURL(/\/books$/)
      await expect(page.getByRole('heading', { level: 1, name: COPY[locale].unavailable })).toHaveCount(0)
      expect(errors).toEqual([])
    } finally {
      await context.close()
    }
  })
}

test('signing in as someone else applies their access', async ({ browser, baseURL }) => {
  // Its own session: signing out ends it, and the other tests share theirs.
  const context = await browser.newContext({ baseURL, viewport: DESKTOP })
  const page = await context.newPage()
  await page.addInitScript(() => window.localStorage.setItem('gssg.lang', 'en'))
  const signIn = async ({ email, password }: { email: string; password: string }): Promise<void> => {
    await page.locator('#login-email').fill(email)
    await page.locator('#login-pwd').fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page.locator('#main-content')).toBeVisible({ timeout: 15_000 })
  }
  try {
    await page.goto('/')
    await signIn(ACCOUNTS.operator)
    await page.goto('/permissions')
    await expectUnavailable(page, 'en')

    await page.getByRole('button', { name: ACCOUNTS.operator.email }).click()
    await page.getByRole('button', { name: 'Sign out', exact: true }).click()
    await page.getByRole('button', { name: 'Use another account' }).click()
    await signIn(ACCOUNTS.admin)
    const catalog = page.waitForResponse((response) => new URL(response.url()).pathname === CATALOG_PATH)
    await page.goto('/permissions')
    expect((await catalog).status()).toBe(200)
    await expect(page.getByRole('heading', { name: COPY.en.permissionStudio })).toBeVisible({ timeout: 20_000 })
  } finally {
    await context.close()
  }
})
