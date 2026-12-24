import { afterEach, describe, expect, it, vi } from 'vitest'

import { periodEnd, todayISO } from './permitUtils'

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
})

describe('todayISO', () => {
  afterEach(() => vi.useRealTimers())

  it('is the UAE day, which starts four hours before the UTC one', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-23T21:00:00Z'))
    expect(todayISO()).toBe('2026-12-24')
  })
})
