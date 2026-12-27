/**
 * The one journey that runs against a real backend: sign in, find an employee, open the record,
 * switch English to Arabic, open Services, switch back and sign out. Nothing is mocked, at phone
 * width, in Chromium and WebKit (an emulation: it says nothing about a physical iPhone).
 *
 * RUN: E2E_REAL_API=1 pnpm -C frontend exec playwright test   (see playwright.config.ts)
 */
import { expect, test, type Page } from '@playwright/test'

// scripts/seed_e2e_db.py seeds these into its temporary database.
const EMAIL = 'e2e.operator@example.com'
const PASSWORD = 'synthetic-e2e-password'
const EMPLOYEE = { id: 'G9001', en: 'Alex Test', ar: 'أحمد تجريبي' }
// A heading wholly in Arabic script: no untranslated English and no raw key.
const ARABIC_ONLY = /^[\p{Script=Arabic}\s]+$/u

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, locale: 'en-US' })

// The profile asks for a signature image; 404 is its answer for "none on file".
const NO_SIGNATURE = `/api/v1/employees/${EMPLOYEE.id}/signature`

/** Page errors, console errors and failed API calls seen while signed in. */
function watch(page: Page): { problems: string[]; stop: () => void } {
  const problems: string[] = []
  let watching = true
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
  page.on('console', (message) => {
    if (!watching || message.type() !== 'error') return
    const { url } = message.location()
    if (!url.split('?')[0].endsWith(NO_SIGNATURE)) problems.push(`console: ${message.text()} ${url}`)
  })
  page.on('response', (response) => {
    const { pathname } = new URL(response.url())
    if (pathname === NO_SIGNATURE && response.status() === 404) return
    if (watching && pathname.startsWith('/api/') && response.status() >= 400) {
      problems.push(`${response.status()} ${response.request().method()} ${pathname}`)
    }
  })
  return { problems, stop: () => (watching = false) }
}

/** Open the navigation drawer from the phone top bar. */
async function openDrawer(page: Page) {
  await page.locator('header').getByRole('button', { name: /^(Menu|القائمة)$/ }).tap()
  const drawer = page.getByRole('dialog')
  await expect(drawer).toBeVisible()
  return drawer
}

async function switchLanguage(page: Page, lang: 'en' | 'ar'): Promise<void> {
  const drawer = await openDrawer(page)
  await drawer.locator('button:has([data-topnav-language-label])').tap()
  await expect(page.locator('html')).toHaveAttribute('lang', lang)
  await expect(page.locator('html')).toHaveAttribute('dir', lang === 'ar' ? 'rtl' : 'ltr')
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
}

/** Neither the document nor the page area can be panned sideways. */
async function expectNoSidewaysScroll(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const main = document.getElementById('main-content')
        const scrollers = [main, ...(main?.children ?? [])].filter((el) => el !== null)
        return {
          document: document.scrollingElement!.scrollWidth - 390,
          main: Math.max(...scrollers.map((el) => el.scrollWidth - el.clientWidth)),
        }
      }),
    )
    .toEqual({ document: 0, main: 0 })
}

test('sign in, look up an employee, switch language, open Services, sign out', async ({ page, playwright, baseURL }) => {
  await page.goto('/')
  await page.locator('#login-email').fill(EMAIL)
  await page.locator('#login-pwd').fill(PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).tap()
  await expect(page.locator('#main-content')).toBeVisible()

  // Signed out, `/auth/me` answers 401 by design, so only the signed-in part is watched.
  const { problems, stop } = watch(page)

  // Employee lookup, then the record itself.
  await (await openDrawer(page)).locator('a[href="/employees"]').tap()
  await page.locator('#main-content input[type="search"], #main-content input[role="combobox"]').first().fill('Alex')
  await page.getByRole('option', { name: new RegExp(EMPLOYEE.en) }).tap()
  await expect(page).toHaveURL(new RegExp(`employee=${EMPLOYEE.id}`))
  await expect(page.locator('#main-content').getByText(EMPLOYEE.en).first()).toBeVisible()
  await page.goto(`/employees/${EMPLOYEE.id}`)
  const title = page.locator('#main-content h1')
  await expect(title).toHaveText('Employee file')
  await expect(page.locator('#main-content').getByText(EMPLOYEE.en).first()).toBeVisible()
  await expectNoSidewaysScroll(page)

  await switchLanguage(page, 'ar')
  await expect(title).toHaveText(ARABIC_ONLY)
  await expect(page.locator('#main-content').getByText(EMPLOYEE.ar).first()).toBeVisible()
  await expectNoSidewaysScroll(page)

  // The Services catalog, still in Arabic. Basic load only.
  await (await openDrawer(page)).locator('a[href="/services"]').tap()
  await expect(page).toHaveURL(/\/services$/)
  await expect(page.locator('#main-content h1')).toHaveText(ARABIC_ONLY)
  await expectNoSidewaysScroll(page)

  await switchLanguage(page, 'en')

  await page.locator('header').getByRole('button', { name: EMAIL }).tap()
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
  stop()
  // A copy of the session cookie, sent from outside the browser: it works until sign-out.
  const session = (await page.context().cookies()).find((cookie) => cookie.name === 'gssg_session')
  const copy = await playwright.request.newContext({
    baseURL,
    extraHTTPHeaders: { cookie: `gssg_session=${session?.value}` },
  })
  const withCopy = async () => (await copy.get(`/api/v1/employees/${EMPLOYEE.id}`)).status()
  expect(await withCopy()).toBe(200)
  await page.getByRole('button', { name: 'Sign out' }).tap()
  // The sign-in page: an account picker once this browser has seen an account, else the form.
  const signInPage = page.locator('.gssg-login')
  await expect(signInPage).toBeVisible()

  // The server session is gone, not just this browser's cookie.
  await expect.poll(withCopy).toBe(401)
  await copy.dispose()

  // Going back stays inside the same document, where a kept cache could repaint the record.
  await page.evaluate((name) => {
    new MutationObserver(() => {
      if (document.body.textContent?.includes(name)) document.documentElement.dataset.leaked = 'true'
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
  }, EMPLOYEE.en)
  await page.goBack()
  await page.goBack()
  await expect(signInPage).toBeVisible()
  await expect(page.locator('#main-content')).toHaveCount(0)
  await expect(page.locator('html')).not.toHaveAttribute('data-leaked')

  // And a fresh load of the record's address asks for a sign-in.
  await page.goto(`/employees/${EMPLOYEE.id}`)
  await expect(signInPage).toBeVisible()
  await expect(page.getByText(EMPLOYEE.en)).toHaveCount(0)

  expect(problems).toEqual([])
})
