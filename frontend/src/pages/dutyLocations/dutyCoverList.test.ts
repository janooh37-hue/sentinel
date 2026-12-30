import { createInstance } from 'i18next'
import { describe, expect, it } from 'vitest'

import { ltr } from '@/lib/bidi'
import { canIssueDutyCoverLetter, type DutyCover } from '@/lib/dutyCover'
import ar from '@/locales/ar.json'
import en from '@/locales/en.json'
import {
  allowedCoverActions,
  availableLetterRefs,
  coverStatusOf,
  formatCoverPeriodText,
  formatCoverRelativeText,
  formatCoverTypeLabel,
  manageDateFormatters,
  normalizeCoverSearch,
  pickCoverCrewName,
  selectCovers,
  splitOpenCovers,
} from './dutyCoverList'

// 2026-12-09 10:30 Dubai time (+04:00) = 2026-12-09T06:30:00Z
const NOW = Date.parse('2026-12-09T06:30:00Z')

function makeCover(overrides: Partial<DutyCover> & { id: number; employee_id: string }): DutyCover {
  return {
    name_en: 'Khalid Nasser',
    name_ar: 'خالد ناصر',
    home_department: 'Operations',
    home_unit: 'Main Gate',
    home_post: 'Post 2',
    mode: 'partial',
    whole_days: true,
    starts_at: '2026-12-06T03:00:00Z',
    ends_at: '2026-12-14T15:00:00Z',
    requested_end_at: '2026-12-14T20:00:00Z',
    to_department: 'Operations',
    to_unit: 'North Gate',
    to_post: 'Post 3',
    crew_id: null,
    crew_code: null,
    crew_name_en: null,
    crew_name_ar: null,
    in_home_scope: true,
    in_receiving_scope: false,
    can_manage: true,
    can_issue_letter: true,
    letter_book_id: null,
    letter_ref: null,
    outcome: null,
    ended_at: null,
    ...overrides,
  }
}

async function translator(lang: 'en' | 'ar') {
  const instance = createInstance()
  await instance.init({
    lng: lang,
    fallbackLng: 'en',
    interpolation: { escapeValue: false },
    resources: { en: { translation: en }, ar: { translation: ar } },
  })
  return instance.t.bind(instance)
}

describe('dutyCoverList logic', () => {
  it('picks localized crew names with fallback to the other locale then crew_code', async () => {
    const tEn = await translator('en')
    const tAr = await translator('ar')

    const bilingual = makeCover({
      id: 1,
      employee_id: 'GZ1',
      mode: 'replacement',
      crew_code: 'crew_1',
      crew_name_en: 'First Company',
      crew_name_ar: 'السرية الأولى',
    })
    expect(pickCoverCrewName(bilingual, 'en')).toBe('First Company')
    expect(pickCoverCrewName(bilingual, 'ar')).toBe('السرية الأولى')
    expect(formatCoverTypeLabel(bilingual, 'en', tEn)).toBe('Replacement schedule · First Company')
    expect(formatCoverTypeLabel(bilingual, 'ar', tAr)).toBe('جدول ورديات بديل · السرية الأولى')

    const arOnly = makeCover({
      id: 2,
      employee_id: 'GZ2',
      mode: 'replacement',
      crew_code: 'crew_2',
      crew_name_en: null,
      crew_name_ar: 'السرية الثانية',
    })
    expect(pickCoverCrewName(arOnly, 'en')).toBe('السرية الثانية')
    expect(pickCoverCrewName(arOnly, 'ar')).toBe('السرية الثانية')

    const enOnly = makeCover({
      id: 3,
      employee_id: 'GZ3',
      mode: 'replacement',
      crew_code: 'crew_3',
      crew_name_en: 'Alpha Shift',
      crew_name_ar: null,
    })
    expect(pickCoverCrewName(enOnly, 'ar')).toBe('Alpha Shift')

    const codeOnly = makeCover({
      id: 4,
      employee_id: 'GZ4',
      mode: 'replacement',
      crew_code: 'crew_4',
      crew_name_en: null,
      crew_name_ar: null,
    })
    expect(pickCoverCrewName(codeOnly, 'en')).toBe('crew_4')
    expect(pickCoverCrewName(codeOnly, 'ar')).toBe('crew_4')
  })

  it('requires all six server capabilities in canIssueDutyCoverLetter', () => {
    const required = [
      'documents.generate',
      'books.view',
      'books.service.General Book',
      'books.servicerecords.General Book',
      'books.category.12/1',
      'books.writecategory.12/1',
    ] as const
    expect(canIssueDutyCoverLetter((cap) => (required as readonly string[]).includes(cap))).toBe(true)
    for (const missing of required) {
      const allowed = new Set<string>(required.filter((cap) => cap !== missing))
      expect(canIssueDutyCoverLetter((cap) => allowed.has(cap))).toBe(false)
    }
  })

  it('splits open covers by starts_at <= now and sorts each tab by its fixed order', () => {
    const endsToday = makeCover({
      id: 1,
      employee_id: 'GZ106',
      starts_at: '2026-12-07T03:00:00Z',
      ends_at: '2026-12-09T15:00:00Z',
      requested_end_at: '2026-12-09T20:00:00Z',
    })
    const endsLater = makeCover({
      id: 2,
      employee_id: 'GZ101',
      starts_at: '2026-12-06T03:00:00Z',
      ends_at: '2026-12-14T15:00:00Z',
      requested_end_at: '2026-12-14T20:00:00Z',
    })
    const startsSoon = makeCover({
      id: 3,
      employee_id: 'GZ122',
      starts_at: '2026-12-09T11:00:00Z',
      ends_at: '2026-12-09T15:00:00Z',
      requested_end_at: '2026-12-09T15:00:00Z',
      whole_days: false,
    })
    const startsLater = makeCover({
      id: 4,
      employee_id: 'GZ109',
      starts_at: '2026-12-12T03:00:00Z',
      ends_at: '2026-12-16T15:00:00Z',
      requested_end_at: '2026-12-16T20:00:00Z',
    })

    const { current, upcoming } = splitOpenCovers([endsLater, startsLater, endsToday, startsSoon], NOW)
    expect(
      selectCovers(current, {
        tab: 'current',
        canViewIncoming: true,
        canOpenLetter: true,
        direction: 'all',
        search: '',
        letter: '',
      }).map((r) => r.employee_id),
    ).toEqual(['GZ106', 'GZ101'])
    expect(
      selectCovers(upcoming, {
        tab: 'upcoming',
        canViewIncoming: true,
        canOpenLetter: true,
        direction: 'all',
        search: '',
        letter: '',
      }).map((r) => r.employee_id),
    ).toEqual(['GZ122', 'GZ109'])

    const endedOld = makeCover({
      id: 5,
      employee_id: 'GZ112',
      outcome: 'finished',
      ended_at: '2026-12-02T15:00:00Z',
    })
    const endedNew = makeCover({
      id: 6,
      employee_id: 'GZ116',
      outcome: 'cancelled',
      ended_at: '2026-12-06T07:10:00Z',
    })
    expect(
      selectCovers([endedOld, endedNew], {
        tab: 'ended',
        canViewIncoming: true,
        canOpenLetter: true,
        direction: 'all',
        search: '',
        letter: '',
      }).map((r) => r.employee_id),
    ).toEqual(['GZ116', 'GZ112'])
  })

  it('filters by direction, dual-scope deduplication, letter, and normalized EN/AR/digit search', () => {
    const outgoingOnly = makeCover({
      id: 1,
      employee_id: 'GZ101',
      name_en: 'Khalid Nasser',
      name_ar: 'خَالِد ناصِر',
      in_home_scope: true,
      in_receiving_scope: false,
      letter_book_id: 10,
      letter_ref: '12/1/0412',
    })
    const incomingOnly = makeCover({
      id: 2,
      employee_id: 'GZ107',
      name_en: 'Haris Bashir',
      name_ar: 'حارث بشير',
      in_home_scope: false,
      in_receiving_scope: true,
      letter_book_id: 11,
      letter_ref: '12/1/0421',
    })
    const dualScope = makeCover({
      id: 3,
      employee_id: 'GZ109',
      name_en: 'Faris Munir',
      name_ar: 'فارس منير',
      in_home_scope: true,
      in_receiving_scope: true,
      letter_book_id: 12,
      letter_ref: '12/1/0430',
    })
    const rows = [outgoingOnly, incomingOnly, dualScope]

    const allViewer = selectCovers(rows, {
      tab: 'current',
      canViewIncoming: true,
      canOpenLetter: true,
      direction: 'all',
      search: '',
      letter: '',
    })
    expect(allViewer.map((r) => r.employee_id)).toEqual(['GZ101', 'GZ107', 'GZ109'])

    const manageOnly = selectCovers(rows, {
      tab: 'current',
      canViewIncoming: false,
      canOpenLetter: true,
      direction: 'incoming',
      search: '',
      letter: '',
    })
    expect(manageOnly.map((r) => r.employee_id)).toEqual(['GZ101', 'GZ109'])

    expect(
      selectCovers(rows, {
        tab: 'current',
        canViewIncoming: true,
        canOpenLetter: true,
        direction: 'outgoing',
        search: '',
        letter: '',
      }).map((r) => r.employee_id),
    ).toEqual(['GZ101', 'GZ109'])
    expect(
      selectCovers(rows, {
        tab: 'current',
        canViewIncoming: true,
        canOpenLetter: true,
        direction: 'incoming',
        search: '',
        letter: '',
      }).map((r) => r.employee_id),
    ).toEqual(['GZ107', 'GZ109'])

    expect(availableLetterRefs(rows, { canViewIncoming: true, direction: 'outgoing' })).toEqual([
      '12/1/0412',
      '12/1/0430',
    ])
    expect(
      selectCovers(rows, {
        tab: 'current',
        canViewIncoming: true,
        canOpenLetter: true,
        direction: 'all',
        search: '',
        letter: '12/1/0421',
      }).map((r) => r.employee_id),
    ).toEqual(['GZ107'])

    expect(normalizeCoverSearch('خـالِد ١٠١')).toBe('خالد 101')
    expect(
      selectCovers(rows, {
        tab: 'current',
        canViewIncoming: true,
        canOpenLetter: true,
        direction: 'all',
        search: '١٠١',
        letter: '',
      }).map((r) => r.employee_id),
    ).toEqual(['GZ101'])
    expect(
      selectCovers(rows, {
        tab: 'current',
        canViewIncoming: true,
        canOpenLetter: true,
        direction: 'all',
        search: 'خالد',
        letter: '',
      }).map((r) => r.employee_id),
    ).toEqual(['GZ101'])
  })

  it('formats periods and zero-day plurals with bidi LRI/PDI time isolation in Arabic', async () => {
    const tEn = await translator('en')
    const tAr = await translator('ar')
    const fmtEn = manageDateFormatters('en')
    const fmtAr = manageDateFormatters('ar')

    // Whole-day overnight shift: 1 Dec to 20 Dec inclusive, ends_at 21 Dec 07:00 Dubai
    const overnight = makeCover({
      id: 1,
      employee_id: 'GZ104',
      whole_days: true,
      starts_at: '2026-12-01T15:00:00Z',
      requested_end_at: '2026-12-20T20:00:00Z',
      ends_at: '2026-12-21T03:00:00Z',
    })
    expect(formatCoverPeriodText(overnight, fmtEn, tEn)).toBe('1 Dec – 20 Dec')
    expect(formatCoverPeriodText(overnight, fmtAr, tAr)).toBe('من 1 ديسمبر إلى 20 ديسمبر')
    expect(formatCoverRelativeText(overnight, NOW, fmtEn, tEn)).toBe('12 days left')
    expect(formatCoverRelativeText(overnight, NOW, fmtAr, tAr)).toBe('يتبقى 12 يومًا')

    // Same-day exact hours: 9 Dec, 15:00-19:00 Dubai (starts today, count = 0 -> startsDays_zero)
    const sameDay = makeCover({
      id: 2,
      employee_id: 'GZ122',
      whole_days: false,
      starts_at: '2026-12-09T11:00:00Z',
      ends_at: '2026-12-09T15:00:00Z',
      requested_end_at: '2026-12-09T15:00:00Z',
    })
    expect(formatCoverPeriodText(sameDay, fmtEn, tEn)).toBe('9 Dec, 15:00–19:00')
    expect(formatCoverPeriodText(sameDay, fmtAr, tAr)).toBe(
      `9 ديسمبر، من ${ltr('15:00')} إلى ${ltr('19:00')}`,
    )
    expect(formatCoverRelativeText(sameDay, NOW, fmtEn, tEn)).toBe('Starts today')
    expect(formatCoverRelativeText(sameDay, NOW, fmtAr, tAr)).toBe('يبدأ اليوم')

    // Ends today (count = 0 -> leftDays_zero with LRI/PDI isolated time in AR)
    const endsToday = makeCover({
      id: 3,
      employee_id: 'GZ106',
      starts_at: '2026-12-07T03:00:00Z',
      ends_at: '2026-12-09T15:00:00Z',
      requested_end_at: '2026-12-09T20:00:00Z',
    })
    expect(coverStatusOf(endsToday, NOW)).toBe('endsToday')
    expect(formatCoverRelativeText(endsToday, NOW, fmtEn, tEn)).toBe('Ends today at 19:00')
    expect(formatCoverRelativeText(endsToday, NOW, fmtAr, tAr)).toBe(`ينتهي اليوم الساعة ${ltr('19:00')}`)

    const finished = makeCover({
      id: 4,
      employee_id: 'GZ112',
      outcome: 'finished',
      ended_at: '2026-12-02T15:00:00Z',
    })
    expect(formatCoverRelativeText(finished, NOW, fmtEn, tEn)).toBe('Ended 2 Dec')
    expect(formatCoverRelativeText(finished, NOW, fmtAr, tAr)).toBe('انتهى في 2 ديسمبر')

    const cancelled = makeCover({
      id: 5,
      employee_id: 'GZ116',
      outcome: 'cancelled',
      ended_at: '2026-12-06T07:10:00Z',
    })
    expect(formatCoverRelativeText(cancelled, NOW, fmtEn, tEn)).toBe('Cancelled 6 Dec')
    expect(formatCoverRelativeText(cancelled, NOW, fmtAr, tAr)).toBe('أُلغي في 6 ديسمبر')
  })

  it('uses the actual return boundary and time for returned whole-day covers without changing planned ends', async () => {
    const tEn = await translator('en')
    const tAr = await translator('ar')
    const fmtEn = manageDateFormatters('en')
    const fmtAr = manageDateFormatters('ar')

    const returned = makeCover({
      id: 30,
      employee_id: 'GZ115',
      whole_days: true,
      starts_at: '2026-12-02T03:00:00Z',
      ends_at: '2026-12-08T20:00:00Z',
      requested_end_at: '2026-12-08T20:00:00Z',
      outcome: 'returned',
      ended_at: '2026-12-05T09:45:00Z',
    })
    expect(formatCoverPeriodText(returned, fmtEn, tEn)).toBe('2 Dec – 5 Dec at 13:45')
    expect(formatCoverPeriodText(returned, fmtAr, tAr)).toBe(
      `من 2 ديسمبر إلى 5 ديسمبر، ${ltr('13:45')}`,
    )

    const actualEndOnly = makeCover({ ...returned, ended_at: null, ends_at: '2026-12-05T09:45:00Z' })
    expect(formatCoverPeriodText(actualEndOnly, fmtEn, tEn)).toBe('2 Dec – 5 Dec at 13:45')

    const sameDay = makeCover({
      ...returned,
      id: 31,
      starts_at: '2026-12-05T03:00:00Z',
      ended_at: '2026-12-05T09:45:00Z',
    })
    expect(formatCoverPeriodText(sameDay, fmtEn, tEn)).toBe('5 Dec at 13:45')
    expect(formatCoverPeriodText(sameDay, fmtAr, tAr)).toBe(`5 ديسمبر، ${ltr('13:45')}`)

    const planned = makeCover({
      ...returned,
      id: 32,
      outcome: null,
      ended_at: null,
      ends_at: '2026-12-05T09:45:00Z',
    })
    expect(formatCoverPeriodText(planned, fmtEn, tEn)).toBe('2 Dec – 8 Dec')
  })

  it('covers every Arabic plural form (0, 1, 2, 5, 12, 100) for leftDays and startsDays without English leakage', async () => {
    const tAr = await translator('ar')
    const fmtAr = manageDateFormatters('ar')

    for (const [days, expectedLeft, expectedStarts] of [
      [0, `ينتهي اليوم الساعة ${ltr('10:30')}`, 'يبدأ اليوم'],
      [1, 'يتبقى يوم واحد', 'يبدأ خلال يوم واحد'],
      [2, 'يتبقى يومان', 'يبدأ خلال يومين'],
      [5, 'تتبقى 5 أيام', 'يبدأ خلال 5 أيام'],
      [12, 'يتبقى 12 يومًا', 'يبدأ خلال 12 يومًا'],
      [100, 'يتبقى 100 يوم', 'يبدأ خلال 100 يوم'],
    ] as const) {
      const currentCover = makeCover({
        id: 10 + days,
        employee_id: 'GZ200',
        starts_at: '2026-12-08T03:00:00Z',
        ends_at: new Date(NOW + days * 86_400_000).toISOString(),
      })
      const upcomingCover = makeCover({
        id: 20 + days,
        employee_id: 'GZ201',
        starts_at: new Date(NOW + days * 86_400_000 + (days === 0 ? 3_600_000 : 0)).toISOString(),
        ends_at: new Date(NOW + (days + 2) * 86_400_000).toISOString(),
      })
      const leftText = formatCoverRelativeText(currentCover, NOW, fmtAr, tAr)
      const startsText = formatCoverRelativeText(upcomingCover, NOW, fmtAr, tAr)
      expect(leftText).toBe(expectedLeft)
      expect(startsText).toBe(expectedStarts)
      expect(leftText).not.toMatch(/[A-Za-z]/)
      expect(startsText).not.toMatch(/[A-Za-z]/)
    }
  })

  it('computes allowed row actions per permission and cover state', () => {
    const endedWithLetter = makeCover({
      id: 1,
      employee_id: 'GZ112',
      outcome: 'finished',
      ended_at: '2026-12-02T15:00:00Z',
      can_manage: false,
      can_issue_letter: false,
      letter_book_id: 42,
      letter_ref: '12/1/0388',
    })
    expect(
      allowedCoverActions(endedWithLetter, NOW, { canManage: true, canOpenLetter: true, canIssueLetter: true }),
    ).toEqual(['openLetter', 'showLetter'])
    expect(
      allowedCoverActions(endedWithLetter, NOW, { canManage: true, canOpenLetter: false, canIssueLetter: false }),
    ).toEqual([])
  })

  it('keeps EN and AR manage locale key sets in parity with zero-plural overrides', () => {
    const stripPlural = (key: string) => key.replace(/_(zero|one|two|few|many|other)$/, '')
    const enBases = [...new Set(Object.keys(en.dutyLocations.cover.manage).map(stripPlural))].sort()
    const arBases = [...new Set(Object.keys(ar.dutyLocations.cover.manage).map(stripPlural))].sort()
    expect(arBases).toEqual(enBases)

    for (const pluralKey of ['leftDays', 'startsDays']) {
      for (const form of ['zero', 'one', 'two', 'few', 'many', 'other']) {
        expect(ar.dutyLocations.cover.manage).toHaveProperty(`${pluralKey}_${form}`)
      }
      for (const form of ['zero', 'one', 'other']) {
        expect(en.dutyLocations.cover.manage).toHaveProperty(`${pluralKey}_${form}`)
      }
    }
    expect(en.dutyLocations.cover.manage).not.toHaveProperty('endsTodayAt')
    expect(en.dutyLocations.cover.manage).not.toHaveProperty('startsToday')
    expect(en.dutyLocations.cover.manage).not.toHaveProperty('viewCover')
  })
})
