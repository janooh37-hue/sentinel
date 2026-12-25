import { afterEach, describe, expect, it, vi } from 'vitest'

import i18n from '@/lib/i18n'
import { missingScans, periodEnd, todayISO } from './permitUtils'
import { parsePastedPeople } from './rosterRows'

describe('periodEnd', () => {
  // The same cases as the server's period_end: the day before the same date N units later.
  it.each([
    ['2026-12-24', 1, 'day', '2026-12-24'],
    ['2026-12-24', 1, 'week', '2026-12-30'],
    ['2026-12-24', 1, 'month', '2027-01-23'],
    ['2027-01-31', 1, 'month', '2027-02-27'],
    ['2026-07-01', 1, 'year', '2027-06-30'],
  ] as const)('%s for %i %s ends %s', (start, value, unit, end) => {
    expect(periodEnd(start, { value, unit })).toBe(end)
  })

  it('has no end for a period no date can hold', () => {
    expect(periodEnd('2026-12-24', { value: 100_000_000, unit: 'day' })).toBeNull()
    expect(periodEnd('2026-12-24', { value: 9000, unit: 'year' })).toBeNull()
  })
})

describe('todayISO', () => {
  afterEach(() => vi.useRealTimers())

  it('is the UAE day, which starts four hours before the UTC one', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-23T21:00:00Z'))
    expect(todayISO()).toBe('2026-12-24')
  })
})

describe('missingScans', () => {
  it('asks a revoked permit for nothing', () => {
    const missing = { missing_ids: 2, missing_licences: 0 }
    expect(missingScans(i18n.t, { ...missing, derived_status: 'active' })).toBeTruthy()
    expect(missingScans(i18n.t, { ...missing, derived_status: 'revoked' })).toBeNull()
  })
})

describe('parsePastedPeople', () => {
  const read = (text: string) =>
    parsePastedPeople(text).map(({ name, uae_id, nationality, role }) => [name, uae_id, nationality, role])
  const id = '784-1990-1234567-1'

  it('reads the letter table with its header and row numbers', () => {
    expect(read(`م\tالاسم\tرقم الهوية\tالجنسية\tالمهنة\n1\tسالم\t${id}\tمصر\tفني`)).toEqual([['سالم', id, 'مصر', 'فني']])
  })

  it('keeps the other columns in place when an ID is empty or mistyped', () => {
    expect(read('سالم\t\tمصر\tفني')).toEqual([['سالم', '', 'مصر', 'فني']])
    expect(read('سالم\t784-19\tمصر\tفني')).toEqual([['سالم', '784-19', 'مصر', 'فني']])
    expect(read(`علي\tالهند\tسائق\t${id}\nسالم\tمصر\tفني\t`)).toEqual([
      ['علي', id, 'الهند', 'سائق'],
      ['سالم', '', 'مصر', 'فني'],
    ])
  })

  it('reads names alone', () => {
    expect(read('سالم\nعلي')).toEqual([['سالم', '', '', ''], ['علي', '', '', '']])
  })
})
