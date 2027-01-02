import type { Locator, Page, Route, TestInfo } from '@playwright/test'
import { expect, test as base } from '@playwright/test'

import type { WorkforceSnapshot } from '../src/lib/api'

const FIXED_NOW = new Date('2026-09-12T08:00:00.000Z')
const IDLE_ADVANCE_MS = 35_000
const POLL_ADVANCE_MS = 1_100
const FIXTURE_PASSWORD = 'fixture-lock-pass'
const CLASSIFICATION_CODE = '15/1'
const DESKTOP = { width: 1_280, height: 900 }
const WIDE_DESKTOP = { width: 1_440, height: 900 }
const NARROW = { width: 390, height: 844 }

const WORKFORCE = {
  as_of: FIXED_NOW.toISOString(),
  operational_date: '2026-09-12',
  timezone: 'Asia/Dubai',
  evaluation_health: { pending_count: 0, error_count: 0 },
  current_shift: {
    starts_at: '2026-09-12T06:00:00Z',
    ends_at: '2026-09-12T14:00:00Z',
    crews: [
      { code: 'crew_1', name_en: 'First Company', name_ar: 'السرية الأولى' },
      { code: 'office', name_en: 'Administrative staff', name_ar: 'موظفو الإدارة' },
    ],
    scheduled: 8,
    excused: 0,
    evaluated_count: 8,
    pending_or_error_excluded_count: 0,
    working: 8,
  },
  next_shift: {
    starts_at: '2026-09-12T14:00:00Z',
    ends_at: '2026-09-12T22:00:00Z',
    crews: [{ code: 'crew_2', name_en: 'Second Company', name_ar: 'السرية الثانية' }],
    scheduled: 5,
  },
  leave_today: { annual: 0, sick: 0, national_service: 0, other: 0 },
  mapping_completeness: {},
  schedule_completeness: {},
  aggregate: { active_employees: 13, on_site: 8 },
} satisfies WorkforceSnapshot

// Required-field labels append a literal "*" (no space) to the accessible
// name via <span>*</span> inside the same <Label> — see TextField.tsx /
// ClassificationField.tsx. Both Classification and Subject are required in
// the real General Book schema, so their accessible names carry it too.
const COPY = {
  en: {
    classification: 'Classification*',
    create: 'Reserve reference and continue',
    discard: 'Discard draft…',
    discardConfirm: 'Discard draft',
    finish: 'Finish editing',
    finishedPrefix: 'Book saved',
    lock: 'App locked',
    manageTemplates: 'Manage templates',
    noSave: 'Save in Word (Ctrl+S) to see the live paper preview here.',
    reserved: 'Book created — number reserved',
    subject: 'Subject*',
    unlock: 'Unlock',
    wordPage: 'Edit book in Word',
  },
  ar: {
    classification: 'التبويب*',
    create: 'حجز رقم مرجعي والمتابعة',
    discard: 'إلغاء المسودة…',
    finish: 'حفظ الكتاب',
    finishedPrefix: 'تم حفظ الكتاب',
    lock: 'التطبيق مقفل',
    manageTemplates: 'إدارة القوالب',
    reserved: 'تم إنشاء الكتاب وحجز الرقم',
    subject: 'الموضوع*',
    unlock: 'إلغاء القفل',
  },
} as const

type Locale = keyof typeof COPY
type SavedLockLayout = 'band' | 'stack' | 'console'
type VerifyOutcome =
  | 'success'
  | 'wrong-password'
  | 'network-error'
  | 'server-error'
  | { kind: 'deferred-success'; gate: Deferred<void> }

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
}

interface SyntheticBook {
  id: number
  ref_number: string
  category_id: string
  category: {
    id: string
    name_en: string
    name_ar: string
    prefix: string
    requires_approval: boolean
  }
  employee_id: null
  employee_name_snapshot: null
  subject: string
  direction: 'outgoing'
  stamp_style: 'Header Text (Ref: XX-0000)'
  doc_id: null
  created_at: string
  deleted_at: null
  priority: 'Normal'
  approval_state: 'none'
  access_scope: 'full'
  can_write: true
  classification_code: string
  voided_at: string | null
  is_draft: boolean
  edit_session: {
    user_id: number
    user_name: string
    state: 'active'
    last_put_at: string | null
    created_at: string
  } | null
  signing_path: 'in_app'
  submitted_by_user_id: number
  submitted_by_name: string
  submitted_by_g: string
  doc_manager_user_id: null
  doc_manager_name: null
  doc_manager_has_signature: false
  is_word_book: true
  approval_steps: []
  attachment_paths: []
  versions: Array<{
    id: number
    version_no: number
    trigger: string
    status: string
    template_id: 'General Book'
    document_id: number
    has_fields: false
    created_at: string
    created_by_name: string
    docx_url: null
    pdf_url: null
    manager_sig_embedded: false
    signed_pdf_url: null
    signed_source: null
    approval_steps: []
  }>
  original_creator_user_id: number
  included_papers_revision: 0
  included_papers_fixed_page_count: 0
  included_papers_total_page_count: 0
  included_papers: []
  included_papers_history: []
  sms: []
  search_snippet: null
  current_template_id: 'General Book'
  service_id: 'General Book' | 'Report'
}

interface SyntheticSession {
  book_id: number
  ref_number: string
  token: string
  filename: string
  word_url: string
  dav_url: string
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve']
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

class SyntheticApi {
  readonly user = {
    id: 77,
    email: 'lock.fixture@example.invalid',
    employee_id: 'G-LOCK-77',
    name_en: 'Fixture Operator',
    name_ar: 'مشغل الاختبار',
    position: 'Document Controller',
    department: 'Records',
    photo_url: null as string | null,
    role: 'operator' as const,
    scoped_role: null as 'fleet_reporter' | null,
    status: 'active' as const,
    is_admin: false,
    is_manager: false,
    has_signature: false,
    idle_lock_seconds: 30,
    lock_layout: 'band' as SavedLockLayout,
  }

  appearance: { theme: 'light' | 'dark'; font_scale: number } = { theme: 'light', font_scale: 16 }
  workforceAllowed = false
  readonly unhandledRequests: string[] = []
  readonly createdBookIds: number[] = []
  readonly createdSubjects: string[] = []
  readonly finishedBookIds: number[] = []
  readonly discardedBookIds: number[] = []
  readonly reopenedBookIds: number[] = []
  verifyRequests = 0
  getBookRequests = 0
  saveStatusRequests = 0
  documentActivityRequests = 0

  private readonly books = new Map<number, SyntheticBook>()
  private nextBookId = 101
  private createGate: Deferred<void> | null = null
  private finishGate: Deferred<void> | null = null
  private reopenGate: Deferred<void> | null = null
  private readonly verifyOutcomes: VerifyOutcome[] = []

  readonly existingFinishedBookId = 901

  constructor() {
    const existing = this.makeBook(
      this.existingFinishedBookId,
      '15/1/GSSG/0901',
      'Existing records handoff',
    )
    this.finishBook(existing)
    this.books.set(existing.id, existing)
  }

  async install(page: Page): Promise<void> {
    await page.route('**/*', async (route) => this.handleRoute(route))
  }

  queueVerification(...outcomes: VerifyOutcome[]): void {
    this.verifyOutcomes.push(...outcomes)
  }

  deferNextVerification(): () => void {
    const gate = deferred<void>()
    this.verifyOutcomes.push({ kind: 'deferred-success', gate })
    return () => gate.resolve()
  }

  deferNextCreate(): () => void {
    const gate = deferred<void>()
    this.createGate = gate
    return () => gate.resolve()
  }

  deferNextFinish(): () => void {
    const gate = deferred<void>()
    this.finishGate = gate
    return () => gate.resolve()
  }

  deferNextReopen(): () => void {
    const gate = deferred<void>()
    this.reopenGate = gate
    return () => gate.resolve()
  }

  latestCreatedBook(): SyntheticBook {
    const id = this.createdBookIds.at(-1)
    if (id === undefined) throw new Error('No synthetic Word handoff has been created')
    const book = this.books.get(id)
    if (!book) throw new Error(`Synthetic book ${id} is missing`)
    return book
  }

  existingFinishedBook(): SyntheticBook {
    const book = this.books.get(this.existingFinishedBookId)
    if (!book) throw new Error('Synthetic Records fixture is missing')
    return book
  }

  markSaved(bookId: number): void {
    const book = this.requiredBook(bookId)
    if (!book.edit_session) throw new Error(`Synthetic book ${bookId} has no active Word session`)
    book.edit_session.last_put_at = '2026-09-12T08:35:00.000Z'
  }

  isFinished(bookId: number): boolean {
    return this.requiredBook(bookId).edit_session === null
  }

  private makeBook(id: number, ref: string, subject: string): SyntheticBook {
    return {
      id,
      ref_number: ref,
      category_id: 'GS',
      category: {
        id: 'GS',
        name_en: 'General correspondence',
        name_ar: 'المراسلات العامة',
        prefix: 'GS',
        requires_approval: false,
      },
      employee_id: null,
      employee_name_snapshot: null,
      subject,
      direction: 'outgoing',
      stamp_style: 'Header Text (Ref: XX-0000)',
      doc_id: null,
      created_at: '2026-09-12T08:00:00.000Z',
      deleted_at: null,
      priority: 'Normal',
      approval_state: 'none',
      access_scope: 'full',
      can_write: true,
      classification_code: CLASSIFICATION_CODE,
      voided_at: null,
      is_draft: true,
      edit_session: {
        user_id: this.user.id,
        user_name: this.user.name_en,
        state: 'active',
        last_put_at: null,
        created_at: '2026-09-12T08:00:00.000Z',
      },
      signing_path: 'in_app',
      submitted_by_user_id: this.user.id,
      submitted_by_name: this.user.name_en,
      submitted_by_g: this.user.employee_id,
      doc_manager_user_id: null,
      doc_manager_name: null,
      doc_manager_has_signature: false,
      is_word_book: true,
      approval_steps: [],
      attachment_paths: [],
      versions: [],
      original_creator_user_id: this.user.id,
      included_papers_revision: 0,
      included_papers_fixed_page_count: 0,
      included_papers_total_page_count: 0,
      included_papers: [],
      included_papers_history: [],
      sms: [],
      search_snippet: null,
      current_template_id: 'General Book',
      service_id: 'General Book',
    }
  }

  private finishBook(book: SyntheticBook): void {
    book.is_draft = false
    book.edit_session = null
    book.versions.push({
      id: book.id * 10,
      version_no: book.versions.length + 1,
      trigger: 'word_finish',
      status: 'ready',
      template_id: 'General Book',
      document_id: book.id * 100,
      has_fields: false,
      created_at: '2026-09-12T08:40:00.000Z',
      created_by_name: this.user.name_en,
      docx_url: null,
      pdf_url: null,
      manager_sig_embedded: false,
      signed_pdf_url: null,
      signed_source: null,
      approval_steps: [],
    })
  }

  private requiredBook(bookId: number): SyntheticBook {
    const book = this.books.get(bookId)
    if (!book) throw new Error(`Unknown synthetic book ${bookId}`)
    return book
  }

  private sessionFor(book: SyntheticBook, sequence: number): SyntheticSession {
    return {
      book_id: book.id,
      ref_number: book.ref_number,
      token: `synthetic-session-${sequence}-${book.id}`,
      filename: `synthetic-${book.id}.docx`,
      word_url: `ms-word:ofe|u|http://lock-handoff-test.invalid/dav/${book.id}`,
      dav_url: `http://lock-handoff-test.invalid/dav/${book.id}`,
    }
  }

  private async fulfillJson(route: Route, value: unknown, status = 200): Promise<void> {
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(value),
    })
  }

  private async handleRoute(route: Route): Promise<void> {
    const request = route.request()
    const url = new URL(request.url())

    if (url.hostname === 'api.bigdatacloud.net') {
      const city = url.searchParams.get('localityLanguage') === 'ar' ? 'أبوظبي' : 'Abu Dhabi'
      await this.fulfillJson(route, {
        latitude: 24.4539,
        longitude: 54.3773,
        city,
        locality: city,
      })
      return
    }
    if (url.hostname === 'air-quality-api.open-meteo.com') {
      await this.fulfillJson(route, { current: { dust: 12 } })
      return
    }
    if (url.hostname === 'api.open-meteo.com') {
      await this.fulfillJson(route, {
        current: {
          temperature_2m: 32,
          relative_humidity_2m: 44,
          weather_code: 0,
          is_day: 1,
        },
        daily: { temperature_2m_max: [36], temperature_2m_min: [27] },
      })
      return
    }
    if (url.hostname === 'lock-handoff-test.invalid') {
      this.unhandledRequests.push(`${request.method()} ${url.origin}${url.pathname}`)
      await route.abort('failed')
      return
    }

    if (!url.pathname.startsWith('/api/')) {
      await route.continue()
      return
    }
    if (!url.pathname.startsWith('/api/v1/')) {
      this.unhandledRequests.push(`${request.method()} ${url.pathname}`)
      await route.abort('failed')
      return
    }

    const method = request.method()
    const path = decodeURIComponent(url.pathname.slice('/api/v1'.length))

    if (method === 'GET' && path === '/auth/me') {
      await this.fulfillJson(route, this.user)
      return
    }
    if (method === 'GET' && path === '/auth/me/capabilities') {
      // General Book is a quick-action-gated template: the gallery filter
      // requires documents.generate + books.view + the per-service
      // books.service.<id> capability (see isQuickActionAllowed in
      // src/lib/dashboardLayout.ts), not just the first two.
      await this.fulfillJson(route, [
        'documents.generate',
        'books.view',
        'books.service.General Book',
        'books.create',
        'books.edit',
        `books.writecategory.${CLASSIFICATION_CODE}`,
        ...(this.workforceAllowed ? ['workforce.dashboard.view'] : []),
      ])
      return
    }
    // RequireCapability wraps every authenticated route and fetches the full
    // (admin-oriented) catalog to drive its denied/request-access fallback,
    // regardless of whether the current route is authorized — the fixture
    // user always is, so an empty catalog is a valid, unused response.
    if (method === 'GET' && path === '/auth/capabilities') {
      await this.fulfillJson(route, [])
      return
    }
    if (method === 'POST' && path === '/auth/verify-password') {
      this.verifyRequests += 1
      const outcome = this.verifyOutcomes.shift() ?? 'success'
      if (outcome === 'wrong-password') {
        await this.fulfillJson(
          route,
          { error: { code: 'INVALID_PASSWORD', message: 'Password is incorrect', details: {} } },
          401,
        )
        return
      }
      if (outcome === 'network-error') {
        await route.abort('failed')
        return
      }
      if (outcome === 'server-error') {
        await this.fulfillJson(
          route,
          { error: { code: 'VERIFY_UNAVAILABLE', message: 'Verification unavailable', details: {} } },
          503,
        )
        return
      }
      if (typeof outcome === 'object') await outcome.gate.promise
      await route.fulfill({ status: 204, body: '' })
      return
    }
    if (method === 'GET' && path === '/system/migration-status') {
      await this.fulfillJson(route, {
        has_db: true,
        has_data: true,
        v3_data_dir_detected: null,
        last_migration: null,
      })
      return
    }
    if (method === 'GET' && path === '/settings') {
      await this.fulfillJson(route, {
        stamp_style: 'Header Text (Ref: XX-0000)',
        default_manager_id: null,
        manager_hand_sign_default: false,
        ...this.appearance,
        language: 'en',
        sig_personnel_path: null,
        sig_admin_path: null,
        legacy_signature_path: null,
        admin_gate_enabled: false,
        sentry_opt_in: false,
        sms_autosend_enabled: false,
        email_signature: '',
        signature_size_mm: 28,
        signature_boldness: 1,
      })
      return
    }
    if (method === 'GET' && path === '/documents/activity/me') {
      this.documentActivityRequests += 1
      await this.fulfillJson(route, { documents_today: 0, documents_week: 0 })
      return
    }
    if (method === 'GET' && path === '/workforce/access/me' && this.workforceAllowed) {
      await this.fulfillJson(route, { workforce_access_tier: 'organization', scopes: [] })
      return
    }
    if (method === 'GET' && path === '/workforce/dashboard/snapshot' && this.workforceAllowed) {
      await this.fulfillJson(route, WORKFORCE)
      return
    }
    if (method === 'GET' && path === '/email/account') {
      await this.fulfillJson(route, null)
      return
    }
    if (method === 'GET' && path === '/email/draft-templates') {
      await this.fulfillJson(route, { overrides: {}, tokens: {} })
      return
    }
    if (method === 'GET' && path === '/notify/templates') {
      await this.fulfillJson(route, [])
      return
    }
    if (method === 'GET' && path === '/settings/form-papers') {
      await this.fulfillJson(route, { protect_only: false, forms: {} })
      return
    }
    if (method === 'GET' && path === '/feedback/mine') {
      await this.fulfillJson(route, [])
      return
    }
    if (method === 'GET' && path === '/books/awaiting-scan') {
      await this.fulfillJson(route, [])
      return
    }
    if (method === 'GET' && path === '/books/inbox/summary') {
      await this.fulfillJson(route, {
        unread: 0, received: 0, sent: 0, archived: 0, by_purpose: { info: 0, action: 0, reply: 0 },
      })
      return
    }
    if (method === 'GET' && path === '/notifications/decisions') {
      await this.fulfillJson(route, { items: [], total: 0 })
      return
    }
    if (method === 'GET' && path === '/notifications/counts') {
      await this.fulfillJson(route, { approvals: 0, leaves: 0, scans: 0, emails: 0 })
      return
    }
    if (method === 'GET' && path === '/books/approval-summary') {
      await this.fulfillJson(route, {
        can_view_sent: false,
        available_received_kinds: [],
        signature: { count: 0, oldest: null },
        review: { count: 0, oldest: null },
        sent: { count: 0, oldest: null },
        returned_count: 0,
        actionable_count: 0,
      })
      return
    }
    if (method === 'GET' && path === '/inmate-violations/statistics/awaiting-close') {
      await this.fulfillJson(route, { months: [] })
      return
    }
    if (method === 'GET' && path === '/notifications/stream') {
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        headers: { 'cache-control': 'no-cache' },
        body: 'event: counts\ndata: {"approvals":0,"leaves":0,"scans":0,"emails":0}\n\n',
      })
      return
    }
    if (method === 'GET' && path === '/templates') {
      await this.fulfillJson(route, {
        items: [
          {
            id: 'General Book',
            name_en: 'General Book',
            name_ar: 'الكتاب العام',
            form_number: 'GS',
            category: 'admin',
            signing_path: 'in_app',
            has_code: false,
            feature_minted: false,
            notifies_employee: false,
          },
        ],
      })
      return
    }
    if (method === 'GET' && path === '/templates/General Book/fields') {
      await this.fulfillJson(route, {
        meta: {
          id: 'General Book',
          name_en: 'General Book',
          name_ar: 'الكتاب العام',
          form_number: 'GS',
          category: 'admin',
          signing_path: 'in_app',
          has_code: false,
          feature_minted: false,
          notifies_employee: false,
        },
        signing_path: 'in_app',
        attachment_slots: [],
        fields: [
          {
            key: 'subject',
            type: 'text',
            label_en: 'Subject',
            label_ar: 'الموضوع',
            required: true,
          },
          {
            key: 'body',
            type: 'arabic_rich_full',
            label_en: 'Body',
            label_ar: 'المتن',
            required: false,
          },
        ],
      })
      return
    }
    if (method === 'GET' && path === '/books/word-templates') {
      await this.fulfillJson(route, [])
      return
    }
    if (method === 'GET' && path === '/books/classifications') {
      await this.fulfillJson(route, {
        items: [
          {
            code: CLASSIFICATION_CODE,
            name_ar: 'المراسلات العامة',
            name_en: 'General correspondence',
            unit_ar: 'إدارة السجلات',
            unit_en: 'Records',
          },
        ],
      })
      return
    }
    if (method === 'POST' && path === '/books/word-sessions') {
      const body = request.postDataJSON() as { subject?: unknown }
      this.createdSubjects.push(typeof body.subject === 'string' ? body.subject : '')
      const requestNumber = this.createdSubjects.length
      const gate = this.createGate
      this.createGate = null
      if (gate) await gate.promise

      const id = this.nextBookId
      this.nextBookId += 1
      const ref = `${CLASSIFICATION_CODE}/GSSG/${String(id).padStart(4, '0')}`
      const book = this.makeBook(id, ref, this.createdSubjects.at(-1) ?? '')
      this.books.set(id, book)
      this.createdBookIds.push(id)
      await this.fulfillJson(route, this.sessionFor(book, requestNumber))
      return
    }
    if (method === 'GET' && path === '/books/facets') {
      const records = [...this.books.values()].filter((book) => book.voided_at === null)
      await this.fulfillJson(route, {
        total: records.length,
        states: { none: records.length },
        services: [
          { id: 'General Book', count: records.length, states: { none: records.length } },
        ],
      })
      return
    }
    if (method === 'GET' && path === '/book-categories') {
      await this.fulfillJson(route, [
        {
          id: 'GS',
          name_en: 'General correspondence',
          name_ar: 'المراسلات العامة',
          prefix: 'GS',
          requires_approval: false,
        },
      ])
      return
    }
    if (method === 'GET' && path === '/books') {
      const records = [...this.books.values()].filter((book) => book.voided_at === null)
      await this.fulfillJson(route, {
        items: records,
        total: records.length,
        limit: Number(url.searchParams.get('limit') ?? 500),
        offset: 0,
      })
      return
    }

    const statusMatch = path.match(/^\/books\/(\d+)\/word-sessions\/status$/)
    if (method === 'GET' && statusMatch) {
      this.saveStatusRequests += 1
      await this.fulfillJson(route, {
        last_put_at: this.requiredBook(Number(statusMatch[1])).edit_session?.last_put_at ?? null,
      })
      return
    }

    const previewMatch = path.match(/^\/books\/(\d+)\/word-sessions\/preview$/)
    if (method === 'GET' && previewMatch) {
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Synthetic preview omitted' })
      return
    }

    // Records-page preview for an already-finished document (distinct from
    // the Word-session live-preview endpoint above); reached when opening an
    // existing finished record directly, e.g. `/books?open=<id>`.
    const downloadMatch = path.match(/^\/documents\/(\d+)\/download$/)
    if (method === 'GET' && downloadMatch) {
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Synthetic document omitted' })
      return
    }

    const finishMatch = path.match(/^\/books\/(\d+)\/word-sessions\/finish$/)
    if (method === 'POST' && finishMatch) {
      const bookId = Number(finishMatch[1])
      this.finishedBookIds.push(bookId)
      const gate = this.finishGate
      this.finishGate = null
      if (gate) await gate.promise
      const book = this.requiredBook(bookId)
      this.finishBook(book)
      await this.fulfillJson(route, book)
      return
    }

    const wordSessionMatch = path.match(/^\/books\/(\d+)\/word-sessions$/)
    if (wordSessionMatch && method === 'GET') {
      const book = this.requiredBook(Number(wordSessionMatch[1]))
      if (!book.edit_session) {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'NO_ACTIVE_SESSION', message: 'No active editing session for this book' } }),
        })
        return
      }
      await this.fulfillJson(route, {
        ...this.sessionFor(book, 1),
        created_at: book.edit_session.created_at,
        last_put_at: book.edit_session.last_put_at,
        template_name: null,
        subject: book.subject,
        recipient_name: null,
        cc: [],
      })
      return
    }
    if (wordSessionMatch && method === 'DELETE') {
      const bookId = Number(wordSessionMatch[1])
      this.discardedBookIds.push(bookId)
      const book = this.requiredBook(bookId)
      book.voided_at = '2026-09-12T08:45:00.000Z'
      book.is_draft = false
      book.edit_session = null
      await this.fulfillJson(route, book)
      return
    }
    if (wordSessionMatch && method === 'POST') {
      const bookId = Number(wordSessionMatch[1])
      this.reopenedBookIds.push(bookId)
      const gate = this.reopenGate
      this.reopenGate = null
      if (gate) await gate.promise
      const book = this.requiredBook(bookId)
      book.edit_session = {
        user_id: this.user.id,
        user_name: this.user.name_en,
        state: 'active',
        last_put_at: null,
        created_at: '2026-09-12T08:50:00.000Z',
      }
      await this.fulfillJson(route, this.sessionFor(book, 900 + this.reopenedBookIds.length))
      return
    }

    if (method === 'GET' && path === `/books/${this.existingFinishedBookId}/recipients`) {
      await this.fulfillJson(route, [])
      return
    }
    const bookMatch = path.match(/^\/books\/(\d+)$/)
    if (method === 'GET' && bookMatch) {
      this.getBookRequests += 1
      await this.fulfillJson(route, this.requiredBook(Number(bookMatch[1])))
      return
    }

    this.unhandledRequests.push(`${method} ${url.pathname}${url.search}`)
    await route.abort('failed')
  }
}

const test = base.extend<{ backend: SyntheticApi }>({
  // Playwright's fixture teardown parameter is conventionally named `use`,
  // which collides with react-hooks' `/^use[A-Z]?/` Hook-name heuristic and
  // is flagged as a rule violation even though this isn't a component or a
  // React hook. Renamed to sidestep the false positive; Playwright binds the
  // fixture callback's second parameter positionally, not by name.
  backend: async ({ page }, runTest) => {
    const backend = new SyntheticApi()
    await backend.install(page)
    await runTest(backend)
    expect(
      backend.unhandledRequests,
      'Every API request must be explicitly synthetic; live/proxy fallback is forbidden',
    ).toEqual([])
  },
})

test.use({ serviceWorkers: 'block' })
test.describe.configure({ timeout: 45_000 })

async function prepareApp(
  page: Page,
  backend: SyntheticApi,
  options: {
    locale?: Locale
    savedLayout?: SavedLockLayout
    path?: string
    viewport?: { width: number; height: number }
  } = {},
): Promise<Locale> {
  const locale = options.locale ?? 'en'
  backend.user.lock_layout = options.savedLayout ?? 'band'
  await page.setViewportSize(options.viewport ?? DESKTOP)
  await page.clock.install({ time: FIXED_NOW })
  await page.addInitScript((language: Locale) => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    window.localStorage.setItem('gssg.lang', language)
  }, locale)
  await page.goto(options.path ?? '/services/general_book')
  await expect(page.locator('html')).toHaveAttribute('lang', new RegExp(`^${locale}`))
  await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr')
  await expect(page.locator('#main-content')).toBeVisible()
  return locale
}

async function fillGeneralBook(page: Page, locale: Locale, subject: string): Promise<void> {
  const copy = COPY[locale]
  const subjectInput = page.getByRole('textbox', { name: copy.subject, exact: true })
  await expect(subjectInput).toBeVisible()
  await subjectInput.fill(subject)
  await page.getByRole('combobox', { name: copy.classification, exact: true }).click()
  await page.getByRole('option', { name: new RegExp(`^${CLASSIFICATION_CODE.replace('/', '\\/')}`) }).click()
}

/** Creates a General Book, which opens on its own Word page. */
async function createBook(
  page: Page,
  backend: SyntheticApi,
  locale: Locale,
  subject: string,
): Promise<SyntheticBook> {
  await fillGeneralBook(page, locale, subject)
  await page.getByRole('button', { name: COPY[locale].create, exact: true }).click()
  await expect.poll(() => backend.createdBookIds.length).toBeGreaterThan(0)
  const book = backend.latestCreatedBook()
  await expectWordPage(page, book)
  return book
}

const finishButton = (page: Page): Locator => page.getByRole('button', { name: COPY.en.finish, exact: true })

async function expectWordPage(page: Page, book: SyntheticBook): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`/books/${book.id}/word$`))
  await expect(page.getByRole('heading', { level: 1, name: COPY.en.wordPage, exact: true })).toBeVisible()
  await expect(page.locator('#main-content').getByText(book.ref_number, { exact: true })).toBeVisible()
}

function lockDialog(page: Page, locale: Locale): Locator {
  return page.getByRole('dialog', { name: COPY[locale].lock, exact: true })
}

function handoffDialog(page: Page, locale: Locale): Locator {
  return page.getByRole('dialog', { name: COPY[locale].reserved, exact: true })
}

async function expectHandoff(page: Page, locale: Locale, ref: string): Promise<Locator> {
  const dialog = handoffDialog(page, locale)
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText(ref, { exact: true })).toBeVisible()
  return dialog
}

async function expectDesktopLock(lock: Locator): Promise<void> {
  await expect(lock).not.toHaveAttribute('data-layout')
  await expect(lock.locator('#lock-pwd')).toBeFocused()
}

async function idleLock(page: Page, locale: Locale, device: 'desktop' | 'phone' = 'desktop'): Promise<Locator> {
  await page.clock.fastForward(IDLE_ADVANCE_MS)
  const lock = lockDialog(page, locale)
  await expect(lock).toBeVisible()
  if (device === 'phone') {
    await expect(lock).toBeFocused()
  } else {
    await expectDesktopLock(lock)
  }
  return lock
}

async function typePassword(page: Page, password = FIXTURE_PASSWORD): Promise<Locator> {
  const input = page.locator('#lock-pwd')
  await expect(input).toBeVisible()
  await expect(input).toBeEnabled()
  await input.click()
  await expect(input).toBeFocused()
  await page.keyboard.type(password)
  await expect(input).toHaveValue(password)
  return input
}

async function replacePassword(page: Page, password: string): Promise<void> {
  const input = page.locator('#lock-pwd')
  await input.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.type(password)
  await expect(input).toHaveValue(password)
}

async function unlockWithKeyboard(page: Page, locale: Locale): Promise<void> {
  await typePassword(page)
  await page.keyboard.press('Enter')
  await expect(lockDialog(page, locale)).toBeHidden()
}

async function attachPasswordSafeScreenshot(
  page: Page,
  testInfo: TestInfo,
  name: string,
): Promise<void> {
  const input = page.locator('#lock-pwd')
  if ((await input.count()) > 0) await expect(input).toHaveValue('')
  await testInfo.attach(name, {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
}

async function expectClickBlocked(locator: Locator): Promise<void> {
  let blocked = false
  try {
    await locator.click({ timeout: 400 })
  } catch {
    blocked = true
  }
  expect(blocked, 'the active privacy lock must intercept a real background click').toBe(true)
}

async function expectFocusInside(page: Page, selector: string): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate((rootSelector) => {
        const active = document.activeElement
        return active instanceof HTMLElement && active.closest(rootSelector) !== null
      }, selector),
    )
    .toBe(true)
}

async function expectLockUsable(page: Page): Promise<void> {
  const result = await page.locator('.lock-overlay').evaluate((element) => {
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight
    const controls = [
      element.querySelector<HTMLInputElement>('#lock-pwd'),
      element.querySelector<HTMLButtonElement>('button[type="submit"]'),
      element.querySelector<HTMLButtonElement>('.lock-signout, .phone-lock-signout'),
    ]
    return {
      horizontalOverflow: element.scrollWidth - element.clientWidth,
      controls: controls.map((control) => {
        const rect = control?.getBoundingClientRect()
        return rect
          ? {
              bottom: rect.bottom,
              left: rect.left,
              right: rect.right,
              top: rect.top,
              viewportHeight,
              viewportWidth,
            }
          : null
      }),
    }
  })
  expect(result.horizontalOverflow).toBeLessThanOrEqual(1)
  for (const control of result.controls) {
    expect(control).not.toBeNull()
    expect(control!.left).toBeGreaterThanOrEqual(0)
    expect(control!.right).toBeLessThanOrEqual(control!.viewportWidth)
    expect(control!.top).toBeGreaterThanOrEqual(0)
    expect(control!.bottom).toBeLessThanOrEqual(control!.viewportHeight)
  }
}

async function setHeapMarker(page: Page): Promise<void> {
  await page.evaluate(() => {
    ;(window as typeof window & { __lockWordHandoffMarker?: string }).__lockWordHandoffMarker =
      'retained'
  })
}

async function expectHeapMarker(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as typeof window & { __lockWordHandoffMarker?: string })
            .__lockWordHandoffMarker,
      ),
    )
    .toBe('retained')
}

test('main reported path: password input works above an open Word page and retains it through Finish', async ({
  page,
  backend,
}, testInfo) => {
  const locale = await prepareApp(page, backend, { locale: 'en', savedLayout: 'band' })
  const book = await createBook(page, backend, locale, 'Main retained page')
  await expect(finishButton(page)).toBeDisabled()
  await setHeapMarker(page)

  await idleLock(page, locale)
  await expectLockUsable(page)
  await attachPasswordSafeScreenshot(page, testInfo, 'locked-en-desktop')

  const hiddenDiscard = page.locator('button').filter({ hasText: COPY.en.discard }).first()
  await expectClickBlocked(hiddenDiscard)
  expect(backend.discardedBookIds).toEqual([])

  await unlockWithKeyboard(page, locale)
  await expectWordPage(page, book)
  await expectHeapMarker(page)
  await expect(page.getByText(COPY.en.noSave, { exact: true })).toBeVisible()
  await expect(finishButton(page)).toBeDisabled()

  backend.markSaved(book.id)
  await page.clock.fastForward(POLL_ADVANCE_MS)
  await expect(page.getByText(COPY.en.noSave, { exact: true })).toHaveCount(0)
  await expect(finishButton(page)).toBeEnabled()
  await finishButton(page).click()

  await expect(page.getByRole('heading', { level: 1, name: COPY.en.finishedPrefix, exact: true })).toBeVisible()
  await expectHeapMarker(page)
  expect(backend.createdBookIds).toEqual([book.id])
  expect(backend.finishedBookIds).toEqual([book.id])
  expect(backend.discardedBookIds).toEqual([])
  await attachPasswordSafeScreenshot(page, testInfo, 'unlocked-en-finished-handoff')
})

test('save while locked and repeated desktop lock cycles keep one session and one Finish', async ({
  page,
  backend,
}) => {
  const locale = await prepareApp(page, backend, {
    locale: 'en',
    savedLayout: 'console',
    viewport: WIDE_DESKTOP,
  })
  const book = await createBook(page, backend, locale, 'Save while locked')
  const firstPollCount = backend.saveStatusRequests

  await idleLock(page, locale)
  await expectLockUsable(page)
  backend.markSaved(book.id)
  await page.clock.fastForward(POLL_ADVANCE_MS)
  await expect.poll(() => backend.saveStatusRequests).toBeGreaterThan(firstPollCount)
  await unlockWithKeyboard(page, locale)

  await expectWordPage(page, book)
  await expect(finishButton(page)).toBeEnabled()
  await idleLock(page, locale)
  await unlockWithKeyboard(page, locale)
  await page.clock.fastForward(1_000)
  await expect(lockDialog(page, locale)).toBeHidden()
  await expectWordPage(page, book)

  await finishButton(page).click()
  await expect(page.getByRole('heading', { level: 1, name: COPY.en.finishedPrefix, exact: true })).toBeVisible()
  expect(backend.createdBookIds).toEqual([book.id])
  expect(backend.finishedBookIds).toEqual([book.id])
  expect(backend.reopenedBookIds).toEqual([])
})

test('incorrect password and a settled network error stay locked, allow editable retry, and suppress double-submit', async ({
  page,
  backend,
}) => {
  const locale = await prepareApp(page, backend)
  const book = await createBook(page, backend, locale, 'Retry retained page')
  await idleLock(page, locale)
  backend.queueVerification('wrong-password', 'network-error')

  await typePassword(page, 'wrong-fixture-password')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toHaveText('Password is incorrect')
  await expect(page.locator('#lock-pwd')).toBeEnabled()
  await expect(lockDialog(page, locale)).toBeVisible()

  await replacePassword(page, 'network-fixture-password')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toHaveText('Could not reach the server')
  await expect(page.locator('#lock-pwd')).toBeEnabled()
  await expect(lockDialog(page, locale)).toBeVisible()

  const releaseVerification = backend.deferNextVerification()
  await replacePassword(page, FIXTURE_PASSWORD)
  await page.keyboard.press('Enter')
  await expect.poll(() => backend.verifyRequests).toBe(3)
  await expect(page.locator('#lock-pwd')).toBeDisabled()
  await page.keyboard.press('Enter')
  await expect.poll(() => backend.verifyRequests, { timeout: 500 }).toBe(3)
  releaseVerification()

  await expect(lockDialog(page, locale)).toBeHidden()
  await expectWordPage(page, book)
  await expect(page.getByText(COPY.en.noSave, { exact: true })).toBeVisible()
  await expect(finishButton(page)).toBeDisabled()
  expect(backend.finishedBookIds).toEqual([])
  expect(backend.discardedBookIds).toEqual([])

  const storedValues = await page.evaluate(() => [
    ...Object.values(window.localStorage),
    ...Object.values(window.sessionStorage),
  ])
  expect(storedValues.join('\n')).not.toContain(FIXTURE_PASSWORD)
  expect(storedValues.join('\n')).not.toContain('wrong-fixture-password')
  expect(storedValues.join('\n')).not.toContain('network-fixture-password')
})

test('nested discard confirmation survives Escape, focus traversal, and application shortcuts while locked', async ({
  page,
  backend,
}) => {
  const locale = await prepareApp(page, backend, { savedLayout: 'stack' })
  const book = await createBook(page, backend, locale, 'Nested confirmation retained')
  await page.getByRole('button', { name: COPY.en.discard, exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: COPY.en.discardConfirm, exact: true })
  await expect(confirmation).toBeVisible()
  const confirmationText = 'The book will be voided; its number stays in the register. Continue?'
  await expect(confirmation).toContainText(confirmationText)

  await idleLock(page, locale)
  const rawConfirmation = page.locator('[role="dialog"]').filter({ hasText: confirmationText })
  await expect(rawConfirmation).toHaveCount(1)

  for (let index = 0; index < 6; index += 1) {
    await page.keyboard.press('Tab')
    await expectFocusInside(page, '.lock-overlay')
  }
  for (let index = 0; index < 6; index += 1) {
    await page.keyboard.press('Shift+Tab')
    await expectFocusInside(page, '.lock-overlay')
  }

  await page.keyboard.press('Escape')
  await expect(lockDialog(page, locale)).toBeVisible()
  await expect(rawConfirmation).toHaveCount(1)
  expect(backend.discardedBookIds).toEqual([])

  const password = page.locator('#lock-pwd')
  await password.click()
  await page.keyboard.press('Control+n')
  await page.keyboard.press('Control+k')
  await page.keyboard.press('Control+/')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toHaveCount(0)

  const showPassword = lockDialog(page, locale).getByRole('button', { name: 'Show password' })
  await showPassword.focus()
  await page.keyboard.press('Control+n')
  await expect(lockDialog(page, locale)).toBeVisible()
  expect(backend.createdBookIds).toEqual([book.id])
  expect(backend.discardedBookIds).toEqual([])

  await replacePassword(page, FIXTURE_PASSWORD)
  await page.keyboard.press('Enter')
  await expect(lockDialog(page, locale)).toBeHidden()
  await expect(confirmation).toBeVisible()
  await expect(confirmation).toContainText(confirmationText)
  await expectFocusInside(page, '[role="dialog"]')
  expect(backend.verifyRequests).toBe(1)
  expect(backend.finishedBookIds).toEqual([])
  expect(backend.discardedBookIds).toEqual([])
})

test('Finish completing while locked retains the finished view without a duplicate Finish', async ({
  page,
  backend,
}) => {
  const locale = await prepareApp(page, backend)
  const book = await createBook(page, backend, locale, 'Finish settles under lock')
  backend.markSaved(book.id)
  await page.clock.fastForward(POLL_ADVANCE_MS)
  await expect(finishButton(page)).toBeEnabled()

  const releaseFinish = backend.deferNextFinish()
  await finishButton(page).click()
  await expect.poll(() => backend.finishedBookIds).toEqual([book.id])
  await expect(finishButton(page)).toBeDisabled()
  await idleLock(page, locale)

  releaseFinish()
  await expect.poll(() => backend.isFinished(book.id)).toBe(true)
  await page.locator('[data-sileo-toast]').waitFor({ state: 'attached' })
  await expect(page.locator('[data-sileo-toast]')).toBeHidden({ timeout: 1_000 })
  await expect(page.locator('#lock-pwd')).toBeFocused()
  await expect(lockDialog(page, locale)).toBeVisible()
  expect(backend.finishedBookIds).toEqual([book.id])

  await unlockWithKeyboard(page, locale)
  await expect(page.getByRole('heading', { level: 1, name: COPY.en.finishedPrefix, exact: true })).toBeVisible()
  expect(backend.finishedBookIds).toEqual([book.id])
  expect(backend.createdBookIds).toEqual([book.id])
})

test('late create response stays behind the lock and opens the new book once unlocked', async ({
  page,
  backend,
}) => {
  const locale = await prepareApp(page, backend)
  const first = await createBook(page, backend, locale, 'First token')
  await page.getByRole('button', { name: COPY.en.discard, exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: COPY.en.discardConfirm, exact: true })
  await confirmation.getByRole('button', { name: COPY.en.discardConfirm, exact: true }).click()
  await expect(page).toHaveURL(/\/services\/general_book/)
  expect(backend.discardedBookIds).toEqual([first.id])

  const releaseCreate = backend.deferNextCreate()
  await fillGeneralBook(page, locale, 'Replacement token arrives while locked')
  await page.getByRole('button', { name: COPY.en.create, exact: true }).click()
  await expect.poll(() => backend.createdSubjects.length).toBe(2)
  await idleLock(page, locale)

  releaseCreate()
  await expect.poll(() => backend.createdBookIds.length).toBe(2)
  const replacement = backend.latestCreatedBook()
  await expect(page.locator('#lock-pwd')).toBeFocused()
  // The app may already be on the new page; nothing of it can be seen or used.
  await expect(page).toHaveURL(new RegExp(`/books/${replacement.id}/word$`))
  await expect(page.getByText(replacement.ref_number, { exact: true }).first()).toBeHidden()
  await expectFocusInside(page, '.lock-overlay')

  await unlockWithKeyboard(page, locale)
  await expectWordPage(page, replacement)
  await expect(page.locator('#main-content').getByText(first.ref_number, { exact: true })).toHaveCount(0)
  expect(backend.createdBookIds).toEqual([first.id, replacement.id])
  expect(backend.createdSubjects).toEqual(['First token', 'Replacement token arrives while locked'])
  expect(backend.finishedBookIds).toEqual([])
})

test('late Records reopen response stays behind the lock and presents once after unlock', async ({
  page,
  backend,
}) => {
  // Only a scoped reporter's own Report keeps the dialog in Records.
  // Regular editors navigate to the dedicated Word session page instead.
  backend.user.scoped_role = 'fleet_reporter'
  const existing = backend.existingFinishedBook()
  existing.service_id = 'Report'
  existing.ref_number = 'REPORT-0901'
  const locale = await prepareApp(page, backend, {
    path: `/books?open=${existing.id}`,
    viewport: DESKTOP,
  })
  await expect(page.getByText(existing.ref_number, { exact: true }).first()).toBeVisible()

  const releaseReopen = backend.deferNextReopen()
  // The existing More path must retain its handoff through a lock.
  await page.getByRole('button', { name: 'Normal width' }).click()
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page
    .getByRole('menuitem', { name: 'Edit in Word (creates a new version)', exact: true })
    .click()
  await expect.poll(() => backend.reopenedBookIds).toEqual([existing.id])
  await idleLock(page, locale)

  releaseReopen()
  await expect.poll(() => backend.getBookRequests).toBeGreaterThan(0)
  await expect(page.locator('#lock-pwd')).toBeFocused()
  await expect(handoffDialog(page, locale)).toHaveCount(0)
  expect(backend.reopenedBookIds).toEqual([existing.id])

  await unlockWithKeyboard(page, locale)
  await expectHandoff(page, locale, existing.ref_number)
  await expect(page).toHaveURL(/\/books(?:\?|$)/)
  await expectFocusInside(page, '[role="dialog"]')
  expect(backend.reopenedBookIds).toEqual([existing.id])
  expect(backend.createdBookIds).toEqual([])
})

test('Arabic phone shows authorized companies and preserves an ordinary dialog on the next cycle', async ({
  page,
  backend,
}, testInfo) => {
  backend.workforceAllowed = true
  backend.user.photo_url = '/fixture-portrait.svg'
  await page.route('**/fixture-portrait.svg', (route) => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="100"><rect width="80" height="100" fill="teal"/><circle cx="40" cy="40" r="20" fill="white"/></svg>',
  }))
  const locale = await prepareApp(page, backend, {
    locale: 'ar',
    savedLayout: 'stack',
    viewport: NARROW,
  })
  await fillGeneralBook(page, locale, 'اختبار واجهة عربية ضيقة')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  const lock = await idleLock(page, locale, 'phone')
  await expectLockUsable(page)
  await expect(lock.locator('time')).toBeInViewport({ ratio: 1 })
  await expect(lock.locator('time')).toHaveText(/^\d{2}:\d{2}$/)
  await expect(lock.getByText('32°')).toBeVisible()
  await expect(lock.getByText('أبوظبي')).toBeVisible()
  await expect(lock.getByText('على رأس العمل الآن', { exact: true })).toBeVisible()
  await expect(lock.getByText('السرية الأولى', { exact: true })).toBeVisible()
  await expect(lock.getByText('مشغل الاختبار')).toBeVisible()
  const portrait = lock.locator('.phone-lock-account img')
  await expect(portrait).toHaveAttribute('src', backend.user.photo_url)
  await expect(portrait).toBeInViewport({ ratio: 1 })
  await expect(portrait).toHaveJSProperty('naturalWidth', 80)
  await expect(lock.getByText(backend.user.email)).toHaveCount(0)
  await attachPasswordSafeScreenshot(page, testInfo, 'locked-ar-phone')
  await unlockWithKeyboard(page, locale)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expectFocusInside(page, '#main-content')
  await attachPasswordSafeScreenshot(page, testInfo, 'unlocked-ar-narrow-form')

  await page.getByRole('button', { name: COPY.ar.manageTemplates, exact: true }).click()
  const ordinaryDialog = page.getByRole('dialog', {
    name: COPY.ar.manageTemplates,
    exact: true,
  })
  await expect(ordinaryDialog).toBeVisible()
  await idleLock(page, locale, 'phone')
  await page.keyboard.press('Escape')
  await expect(lockDialog(page, locale)).toBeVisible()
  await unlockWithKeyboard(page, locale)
  await expect(ordinaryDialog).toBeVisible()
  await expectFocusInside(page, '[role="dialog"]')
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')
  expect(backend.documentActivityRequests).toBe(0)
  expect(backend.createdBookIds).toEqual([])
  expect(backend.finishedBookIds).toEqual([])
  expect(backend.discardedBookIds).toEqual([])
})

for (const [from, to] of [[700, 1200], [1200, 700]] as const) {
  test(`lock keeps the entered password when resizing from ${from} to ${to}`, async ({ page, backend }) => {
    const locale = await prepareApp(page, backend, { viewport: { width: from, height: 850 } })
    await page.clock.fastForward(IDLE_ADVANCE_MS)
    const lock = lockDialog(page, locale)
    const password = await typePassword(page)
    await lock.getByRole('button', { name: 'Show password' }).click()
    await page.setViewportSize({ width: to, height: 850 })
    await expect(lock.locator('.phone-lock-screen')).toHaveCount(to < 768 ? 1 : 0)
    await expect(password).toHaveValue(FIXTURE_PASSWORD)
    await expect(password).toHaveAttribute('type', 'text')
    await password.press('Enter')
    await expect(lock).toBeHidden()
    expect(backend.verifyRequests).toBe(1)
  })
}

test.describe('phone lock with touch input', () => {
  test.use({ hasTouch: true, isMobile: true, colorScheme: 'dark', reducedMotion: 'reduce' })

  test('short phone keyboard leaves password and secondary actions reachable', async ({
    page,
    backend,
  }, testInfo) => {
    backend.appearance = { theme: 'dark', font_scale: 24 }
    backend.workforceAllowed = true
    const locale = await prepareApp(page, backend, {
      savedLayout: 'console',
      viewport: { width: 844, height: 390 },
    })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(page.locator('html')).toHaveAttribute('data-font-scale', '24')
    const viewport = await page.evaluateHandle(() => {
      document.documentElement.style.setProperty('--safe-left', '48px')
      document.documentElement.style.setProperty('--safe-bottom', '21px')
      const visual = Object.assign(new EventTarget(), {
        width: window.innerWidth,
        height: window.innerHeight,
        offsetTop: 0,
        offsetLeft: 0,
        scale: 1,
      })
      Object.defineProperty(window, 'visualViewport', { value: visual, configurable: true })
      return visual
    })

    await page.getByRole('button', { name: backend.user.email, exact: true }).tap()
    const menu = page.getByRole('dialog', { name: 'Account', exact: true })
    await expect(menu.getByRole('button', { name: 'Shorter lock timer' })).toBeVisible()
    await menu.getByRole('button', { name: 'Lock app' }).tap()
    const lock = lockDialog(page, locale)
    const signOut = lock.getByRole('button', { name: 'Not you? Sign out', exact: true })
    await expect(lock).toBeFocused()
    await expect(lock.locator('time')).toBeInViewport({ ratio: 1 })
    await expect(lock.getByText('32°', { exact: true })).toBeInViewport({ ratio: 1 })
    await expect(lock.getByText('First Company', { exact: true })).toBeInViewport({ ratio: 1 })
    await expect(lock.locator('.phone-lock-account svg')).toBeVisible()
    await expect(signOut).toBeInViewport({ ratio: 1 })
    await attachPasswordSafeScreenshot(page, testInfo, 'locked-en-phone-landscape')

    const password = lock.getByLabel('Password', { exact: true })
    await password.tap()
    // Emulate the iOS layout viewport staying tall while the visible part pans
    // and shrinks. The focus and scroll actions below use the browser itself.
    await viewport.evaluate((visual) => {
      visual.height = 172
      visual.offsetTop = 20
      visual.dispatchEvent(new Event('resize'))
      visual.dispatchEvent(new Event('scroll'))
    })
    await expect(password).toBeInViewport({ ratio: 1 })
    await password.fill(FIXTURE_PASSWORD)
    const reveal = lock.getByRole('button', { name: 'Show password', exact: true })
    await page.keyboard.press('Tab')
    await expect(reveal).toBeFocused()
    await expect(reveal).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Tab')
    await expect(lock.getByRole('button', { name: 'Unlock', exact: true })).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Tab')
    await expect(signOut).toBeFocused()
    await expect(signOut).toBeInViewport({ ratio: 1 })
    await password.fill('')
    await attachPasswordSafeScreenshot(page, testInfo, 'locked-en-phone-keyboard')

    await page.setViewportSize({ width: 320, height: 700 })
    await expect.poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]))
      .toEqual([320, 700])
    await viewport.evaluate((visual) => {
      document.documentElement.style.removeProperty('--safe-left')
      visual.width = window.innerWidth
      visual.height = window.innerHeight
      visual.offsetTop = 0
      visual.dispatchEvent(new Event('resize'))
    })
    await expect(password).toBeFocused()
    await expect(password).toBeInViewport({ ratio: 1 })
    await lock.locator('time').scrollIntoViewIfNeeded()
    await expect(lock.locator('time')).toBeInViewport({ ratio: 1 })
    await attachPasswordSafeScreenshot(page, testInfo, 'locked-en-phone-large-type')

    await password.fill(FIXTURE_PASSWORD)
    await password.press('Enter')
    await expect(lock).toBeHidden()
    expect(backend.verifyRequests).toBe(1)
    await viewport.dispose()

    await page.setViewportSize(DESKTOP)
    await page.getByRole('button', { name: backend.user.email, exact: true }).tap()
    const lockApp = menu.getByRole('button', { name: 'Lock app', exact: true })
    await expect(lockApp).toBeVisible()
    await expect(menu.getByRole('button', { name: /^(Command band|Central stack|Briefing console)$/ })).toHaveCount(0)
    await lockApp.tap()
    await expectDesktopLock(lock)
    await attachPasswordSafeScreenshot(page, testInfo, 'locked-en-desktop-after-phone')
  })
})
