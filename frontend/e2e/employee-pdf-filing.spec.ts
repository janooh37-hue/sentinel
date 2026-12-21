/**
 * Employee PDF filing — synthetic repeatable browser verification (EN desktop & AR phone).
 *
 * Fully mocked API via `page.route('**\/api/**')` with a stateful in-memory vault
 * so uploads, editable names, refetch/reload persistence, language switches,
 * partial failures, and viewer-only hiding all exercise the real React app
 * without touching production data or requiring a live backend.
 *
 * RUN (from worktree root):
 *   pnpm -C frontend exec vite --port 5199 --strictPort --host 127.0.0.1        # terminal A
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:5199 \
 *     pnpm -C frontend exec playwright test e2e/employee-pdf-filing.spec.ts
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import type { Page, Route, TestInfo } from '@playwright/test'
import { expect, test } from '@playwright/test'

type Lang = 'en' | 'ar'

interface VaultEntry {
  filename: string
  kind: 'uae_id' | 'passport' | 'other' | 'leaves' | 'violations' | 'profile_pdfs'
  size_bytes: number
  modified: string
  is_pdf: boolean
}

const PDF_BYTES = readFileSync(
  fileURLToPath(
    new URL('../../backend/tests/fixtures/scan_triage/returned-form-text.pdf', import.meta.url),
  ),
)

const EMPLOYEE_ID = 'G1001'

function parseMultipart(contentType: string, body: Buffer): {
  fields: Record<string, string>
  file?: { filename: string; bytes: Buffer }
} {
  const match = /boundary=([^;\s]+)/i.exec(contentType)
  if (!match) return { fields: {} }
  const boundary = `--${match[1].replace(/^"|"$/g, '')}`
  const parts = body.toString('latin1').split(boundary).slice(1, -1)
  const fields: Record<string, string> = {}
  let file: { filename: string; bytes: Buffer } | undefined

  for (const part of parts) {
    const sep = part.indexOf('\r\n\r\n')
    if (sep < 0) continue
    const rawHeaders = part.slice(0, sep)
    const rawValue = part.slice(sep + 4).replace(/\r\n$/, '')
    const nameMatch = /name="([^"]+)"/.exec(rawHeaders)
    if (!nameMatch) continue
    const fieldName = nameMatch[1]
    const fileMatch = /filename="([^"]*)"/.exec(rawHeaders)
    if (fileMatch) {
      file = {
        filename: Buffer.from(fileMatch[1], 'latin1').toString('utf8'),
        bytes: Buffer.from(rawValue, 'latin1'),
      }
    } else {
      fields[fieldName] = Buffer.from(rawValue, 'latin1').toString('utf8')
    }
  }
  return { fields, file }
}

function normalizeName(originalFilename: string, documentName: string | undefined): string {
  const strip = (s: string): string => s.replace(/(?:\.pdf)+$/i, '').trim()
  const trimmed = (documentName ?? '').trim()
  if (!trimmed) return originalFilename
  const stem = strip(trimmed)
  if (!stem || stem === strip(originalFilename)) return originalFilename
  return `${stem}.pdf`
}

function collisionSafe(existing: Set<string>, desired: string): string {
  if (!existing.has(desired)) return desired
  const stem = desired.replace(/\.pdf$/i, '')
  let n = 1
  while (existing.has(`${stem}_${n}.pdf`)) n += 1
  return `${stem}_${n}.pdf`
}

interface MockOptions {
  lang: Lang
  canManageVault?: boolean
  failOnceOnOriginalName?: string
}

async function installSyntheticBackend(page: Page, options: MockOptions) {
  let activeLang: Lang = options.lang
  const canManageVault = options.canManageVault ?? true
  let failOnceTarget = options.failOnceOnOriginalName ?? null
  const unstubbed: string[] = []

  const profilePdfs: VaultEntry[] = [
    {
      filename: 'Training certificate.pdf',
      kind: 'profile_pdfs',
      size_bytes: PDF_BYTES.length,
      modified: '2026-12-08T10:00:00',
      is_pdf: true,
    },
  ]
  const storedBytes = new Map<string, Buffer>([['Training certificate.pdf', PDF_BYTES]])
  let uploadTick = 1

  const capabilities = [
    'dashboard.view',
    'employees.view',
    'books.view',
    ...(canManageVault ? ['employees.vault.manage'] : []),
  ]

  const sessionUser = {
    id: 1,
    email: 'synthetic.operator@example.invalid',
    employee_id: 'G0000',
    name_en: 'Synthetic Operator',
    name_ar: 'مشغّل تجريبي',
    position: 'HR Officer',
    department: 'HR',
    photo_url: null,
    role: canManageVault ? 'manager' : 'operator',
    status: 'active',
    is_admin: false,
    is_manager: canManageVault,
    has_signature: false,
    idle_lock_seconds: 1800,
    lock_layout: 'default',
    scoped_role: null,
  }

  const employeeDetail = {
    employee: {
      id: EMPLOYEE_ID,
      name_en: 'Salem Ali',
      name_ar: 'سالم علي',
      position: 'Security officer',
      position_ar: 'فرد أمن',
      department: 'Operations',
      duty_unit: 'Unit A',
      duty_post: 'Gate 1',
      status: 'Active',
      has_photo: false,
      photo_version: null,
      has_passport_scan: false,
      former_ids: [],
    },
    stats: {
      documents: 2,
      leaves_taken_days: 5,
      leaves_allowed_days: 30,
      violations: 0,
      absence_days: 0,
      ledger_count: 0,
      tenure_years: 2.5,
    },
    recent_documents: [
      {
        id: 101,
        template_id: 'leave_application',
        ref_number: 'LV-2026-018',
        created_at: '2026-12-04T08:00:00Z',
        book_id: 201,
        approval_state: 'approved',
      },
      {
        id: 102,
        template_id: 'hr_request',
        ref_number: 'HR-2026-046',
        created_at: '2026-12-02T08:00:00Z',
        book_id: 202,
        approval_state: 'pending',
      },
    ],
    recent_leaves: [],
    recent_violations: [],
    recent_absences: [],
    recent_ledger: [],
    recent_activity: [],
    recent_sms: [],
    missing_fields: [],
    completeness: { filled: 14, tracked: 14 },
  }

  await page.addInitScript((lang: Lang) => {
    window.localStorage.setItem('gssg.lang', lang)
  }, activeLang)

  await page.route('**/api/v1/**', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname.replace(/^\/api\/v1/, '')
    const method = req.method()

    const json = (data: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(data),
      })

    if (method === 'GET' && path === '/auth/me') return json(sessionUser)
    if (method === 'GET' && path === '/auth/me/capabilities') return json(capabilities)
    if (method === 'GET' && path === '/auth/capabilities') return json([])
    if (method === 'GET' && path === '/system/migration-status') {
      return json({ has_db: true, has_data: true, v3_data_dir_detected: null, last_migration: null })
    }
    if (method === 'GET' && path === '/settings') {
      return json({
        stamp_style: 'x',
        default_manager_id: null,
        manager_hand_sign_default: false,
        theme: 'light',
        language: activeLang,
        font_scale: 16,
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
      })
    }
    if (method === 'PATCH' && path === '/settings') {
      const payload = req.postDataJSON() as { language?: Lang } | null
      if (payload?.language === 'en' || payload?.language === 'ar') {
        activeLang = payload.language
      }
      return json({ language: activeLang })
    }
    if (method === 'GET' && path === '/email/account') return json(null)
    if (method === 'GET' && path === '/email/draft-templates') return json([])
    if (method === 'GET' && path === '/notifications/counts') {
      return json({ approvals: 0, leaves: 0, scans: 0, emails: 0, monthly_reviews: 0, monthly_approvals: 0 })
    }
    if (method === 'GET' && path === '/notifications/decisions') return json({ items: [], total: 0 })
    if (method === 'GET' && path === '/notifications/stream') {
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' })
    }
    if (method === 'GET' && path === '/inmate-violations/statistics/awaiting-close') {
      return json({ months: [], count: 0 })
    }
    if (method === 'GET' && path === '/books/approval-summary') {
      return json({ awaiting: 0, my_pending: 0, returned_to_me: 0, urgent: 0 })
    }
    if (method === 'GET' && path === '/books/inbox/summary') {
      return json({ awaiting: 0, returned: 0, awaiting_scan: 0, total: 0 })
    }
    if (method === 'GET' && path === '/scan-inbox/count') {
      return json({ awaiting_confirmation: 0, unrouted: 0, total: 0 })
    }
    if (method === 'GET' && path === '/ledger/unread-recent') return json({ items: [], total_unread: 0 })
    if (method === 'GET' && path === '/ledger/unread-count') return json({ count: 0 })
    if (method === 'GET' && path === '/ledger/flag-count') return json({ count: 0 })
    if (method === 'GET' && path === '/leaves/awaiting-return/count') return json({ count: 0 })
    if (method === 'GET' && path === '/workforce/access/me') {
      return json({ workforce_access_tier: 'none', scopes: [] })
    }
    if (method === 'GET' && path === `/employees/${EMPLOYEE_ID}/detail`) {
      return json(employeeDetail)
    }
    if (method === 'GET' && path === `/employees/${EMPLOYEE_ID}/vault`) {
      return json({
        employee_id: EMPLOYEE_ID,
        folders: {
          uae_id: [],
          passport: [],
          other: [
            {
              filename: 'legacy_other.pdf',
              kind: 'other',
              size_bytes: 512,
              modified: '2025-01-01T00:00:00',
              is_pdf: true,
            },
          ],
          leaves: [],
          violations: [],
          profile_pdfs: [...profilePdfs],
        },
      })
    }
    if (method === 'POST' && path === `/employees/${EMPLOYEE_ID}/vault/upload`) {
      if (!canManageVault) {
        return json(
          { error: { code: 'FORBIDDEN', message: 'Missing capability', details: { capability: 'employees.vault.manage' } } },
          403,
        )
      }
      const parsed = parseMultipart(req.headers()['content-type'] ?? '', req.postDataBuffer() ?? Buffer.alloc(0))
      const original = parsed.file?.filename ?? 'upload.pdf'
      if (failOnceTarget && original === failOnceTarget) {
        failOnceTarget = null
        return json(
          { error: { code: 'SERVER_BUSY', message: 'Temporary upload error' } },
          503,
        )
      }
      const desired = normalizeName(original, parsed.fields.document_name)
      const existing = new Set(profilePdfs.map((entry) => entry.filename))
      const stored = collisionSafe(existing, desired)
      const entry: VaultEntry = {
        filename: stored,
        kind: 'profile_pdfs',
        size_bytes: parsed.file?.bytes.length ?? PDF_BYTES.length,
        modified: `2026-12-09T10:${String(uploadTick).padStart(2, '0')}:00`,
        is_pdf: true,
      }
      uploadTick += 1
      profilePdfs.push(entry)
      storedBytes.set(stored, parsed.file?.bytes ?? PDF_BYTES)
      return json(entry, 201)
    }
    if (method === 'GET' && path.startsWith(`/employees/${EMPLOYEE_ID}/vault/profile_pdfs/`) && path.endsWith('/download')) {
      const encoded = path
        .slice(`/employees/${EMPLOYEE_ID}/vault/profile_pdfs/`.length)
        .slice(0, -'/download'.length)
      const filename = decodeURIComponent(encoded)
      const bytes = storedBytes.get(filename) ?? PDF_BYTES
      if (url.searchParams.get('encoding') === 'base64') {
        return route.fulfill({
          status: 200,
          contentType: 'text/plain',
          body: bytes.toString('base64'),
        })
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/pdf',
        headers: {
          'Content-Disposition': `attachment; filename*=utf-8''${encodeURIComponent(filename)}`,
        },
        body: bytes,
      })
    }

    unstubbed.push(`${method} ${path}`)
    return route.abort()
  })

  return {
    assertAllStubbed: () => {
      expect(unstubbed, `unstubbed API calls: ${unstubbed.join(', ')}`).toEqual([])
    },
    setLang: (next: Lang) => {
      activeLang = next
    },
  }
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  expect(
    metrics.scrollWidth,
    `page overflows horizontally: ${metrics.scrollWidth} > ${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1)
}

async function attachShot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const png = await page.screenshot({ fullPage: false })
  await testInfo.attach(name, { body: png, contentType: 'image/png' })
}

test.describe('Employee profile PDF filing', () => {
  test('EN desktop: editable multi-file names, partial retry, refetch, filters, and preview', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const errors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('503 (Service Unavailable)')) {
        errors.push(msg.text())
      }
    })

    const backend = await installSyntheticBackend(page, {
      lang: 'en',
      canManageVault: true,
      failOnceOnOriginalName: 'scan_retry.pdf',
    })

    await page.goto(`/employees/${EMPLOYEE_ID}?tab=documents`)
    await expect(page.getByRole('button', { name: 'Upload PDF' })).toBeVisible({ timeout: 15_000 })
    // Documents chip = 2 books + 1 profile_pdf = 3 (legacy `other` file excluded).
    await expect(page.getByRole('tab', { name: /Documents\s*3/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /Training certificate\.pdf/ })).toBeVisible()
    await expect(page.getByText('legacy_other.pdf')).toHaveCount(0)
    await expectNoHorizontalOverflow(page)

    // Open Upload PDF dialog and confirm target employee.
    await page.getByRole('button', { name: 'Upload PDF' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('Salem Ali')
    await expect(dialog).toContainText(EMPLOYEE_ID)

    // Pick 4 PDFs with independent names: EN, Arabic, trailing .pdf, blank, plus 1 transient failure.
    await dialog.locator('input[type="file"]').setInputFiles([
      { name: 'scan_en.pdf', mimeType: 'application/pdf', buffer: PDF_BYTES },
      { name: 'scan_ar.pdf', mimeType: 'application/pdf', buffer: PDF_BYTES },
      { name: 'scan_retry.pdf', mimeType: 'application/pdf', buffer: PDF_BYTES },
      { name: 'KeepOriginal.pdf', mimeType: 'application/pdf', buffer: PDF_BYTES },
    ])

    const rows = dialog.getByTestId('pdf-queue-item')
    await expect(rows).toHaveCount(4)
    await expect(rows.nth(0).getByRole('textbox')).toHaveValue('scan_en')
    await expect(rows.nth(0)).toContainText('scan_en.pdf')

    await rows.nth(0).getByRole('textbox').fill('Medical Report.pdf')
    await rows.nth(1).getByRole('textbox').fill('تعهد موقّع')
    await rows.nth(2).getByRole('textbox').fill('Safety Brief')
    await rows.nth(3).getByRole('textbox').fill('   ')

    await attachShot(page, testInfo, 'employee-pdf-filing-en-dialog.png')
    await dialog.getByRole('button', { name: 'File to profile' }).click()

    // Partial failure keeps dialog open, locks succeeded items, preserves failed item's name.
    await expect(dialog.getByRole('button', { name: 'Retry failed' })).toBeVisible()
    await expect(rows.nth(0).getByRole('textbox')).toBeDisabled()
    await expect(rows.nth(2).getByRole('textbox')).toHaveValue('Safety Brief')
    await expect(rows.nth(2).getByRole('textbox')).toBeEnabled()

    // Retry only uploads Safety Brief.pdf (never duplicating the 3 already filed).
    await dialog.getByRole('button', { name: 'Retry failed' }).click()
    await expect(dialog).toBeHidden()

    await expect(page.getByRole('tab', { name: /Documents\s*7/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /Medical Report\.pdf/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /تعهد موقّع\.pdf/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /Safety Brief\.pdf/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /KeepOriginal\.pdf/ })).toBeVisible()
    await expect(page.getByText('Medical Report.pdf.pdf')).toHaveCount(0)

    await attachShot(page, testInfo, 'employee-pdf-filing-en-desktop.png')

    // Reload proves server persistence across refetch.
    await page.reload()
    await expect(page.getByRole('tab', { name: /Documents\s*7/ })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: /Medical Report\.pdf/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /تعهد موقّع\.pdf/ })).toBeVisible()

    // Filter pills work cleanly.
    await page.getByRole('button', { name: 'Uploaded', exact: true }).click()
    await expect(page.getByRole('button', { name: /LV-2026-018/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /Medical Report\.pdf/ })).toBeVisible()

    // Open uploaded PDF in DocumentViewerDialog.
    await page.getByRole('button', { name: /Medical Report\.pdf/ }).click()
    const viewer = page.getByRole('dialog', { name: 'Preview' })
    await expect(viewer).toBeVisible()
    await expect(viewer).toContainText('Medical Report.pdf')
    const pageCanvas = viewer.locator('canvas').first()
    await expect(pageCanvas).toBeInViewport()
    const zoom = viewer.getByRole('button', { name: 'Zoom in', exact: true })
    const rotate = viewer.getByRole('button', { name: 'Rotate', exact: true })
    const initial = await pageCanvas.evaluate((c) => c.clientWidth)
    await viewer.getByRole('button', { name: 'Fit width', exact: true }).click()
    await expect.poll(() => pageCanvas.evaluate((c) => c.clientWidth)).toBeGreaterThan(initial)
    await viewer.getByRole('button', { name: 'Fit to view', exact: true }).click()
    await expect.poll(() => pageCanvas.evaluate((c) => c.clientWidth)).toBe(initial)
    await zoom.click()
    await expect.poll(() => pageCanvas.evaluate((c) => c.clientWidth)).toBeGreaterThan(initial)
    await rotate.click()
    await expect(zoom).toBeInViewport({ ratio: 1 })
    await expect(rotate).toBeInViewport({ ratio: 1 })
    await expect.poll(() => pageCanvas.evaluate((c) => c.clientWidth > c.clientHeight)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(viewer).toBeHidden()

    await expectNoHorizontalOverflow(page)
    expect(errors, `console errors: ${errors.join(' | ')}`).toHaveLength(0)
    backend.assertAllStubbed()
  })

  test('AR phone (RTL): editable Arabic rename, untranslated filenames, and zero overflow', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const errors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('503 (Service Unavailable)')) {
        errors.push(msg.text())
      }
    })

    const backend = await installSyntheticBackend(page, {
      lang: 'ar',
      canManageVault: true,
    })

    await page.goto(`/employees/${EMPLOYEE_ID}?tab=documents`)
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')
    await expect(page.getByRole('button', { name: 'رفع ملف PDF' })).toBeVisible({ timeout: 15_000 })
    // Existing EN filename stays untranslated in Arabic UI.
    await expect(page.getByRole('button', { name: /Training certificate\.pdf/ })).toBeVisible()
    await expectNoHorizontalOverflow(page)

    await page.getByRole('button', { name: 'رفع ملف PDF' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('سالم علي')
    await expect(dialog).toContainText(EMPLOYEE_ID)

    await dialog.locator('input[type="file"]').setInputFiles([
      { name: 'scan_mobile.pdf', mimeType: 'application/pdf', buffer: PDF_BYTES },
    ])

    const row = dialog.getByTestId('pdf-queue-item').first()
    await expect(row).toContainText('scan_mobile.pdf')
    await row.getByRole('textbox').fill('شهادة إتمام الدورة')
    await attachShot(page, testInfo, 'employee-pdf-filing-ar-phone-dialog.png')

    await dialog.getByRole('button', { name: 'حفظ في ملف الموظف' }).click()
    await expect(dialog).toBeHidden()

    await expect(page.getByRole('button', { name: /شهادة إتمام الدورة\.pdf/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /المستندات\s*4/ })).toBeVisible()
    await expectNoHorizontalOverflow(page)
    await attachShot(page, testInfo, 'employee-pdf-filing-ar-phone.png')

    // Reload in English: Arabic filename remains untranslated.
    backend.setLang('en')
    await page.addInitScript(() => {
      window.localStorage.setItem('gssg.lang', 'en')
    })
    await page.evaluate(() => {
      window.localStorage.setItem('gssg.lang', 'en')
    })
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr')
    await expect(page.getByRole('button', { name: /شهادة إتمام الدورة\.pdf/ })).toBeVisible({
      timeout: 15_000,
    })

    expect(errors, `console errors: ${errors.join(' | ')}`).toHaveLength(0)
    backend.assertAllStubbed()
  })

  test('viewer without employees.vault.manage cannot see Upload PDF control', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    const backend = await installSyntheticBackend(page, {
      lang: 'en',
      canManageVault: false,
    })

    await page.goto(`/employees/${EMPLOYEE_ID}?tab=documents`)
    await expect(page.getByRole('button', { name: /Training certificate\.pdf/ })).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByRole('button', { name: 'Upload PDF' })).toHaveCount(0)
    backend.assertAllStubbed()
  })
})
