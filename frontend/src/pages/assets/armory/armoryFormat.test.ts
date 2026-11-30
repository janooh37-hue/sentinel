import { describe, expect, it } from 'vitest'

import { orgInputToInstant } from './armoryFormat'

describe('orgInputToInstant', () => {
  it('converts an organization-local value to an offset instant', () => {
    expect(orgInputToInstant('2026-02-28T10:00')).toBe('2026-02-28T10:00:00+04:00')
    expect(orgInputToInstant('2026-03-01T00:30', 'UTC')).toBe('2026-03-01T00:30:00+00:00')
  })

  it.each(['2026-02-31T10:00', '2026-13-01T10:00', '2026-04-00T10:00', '2026-02-28T24:00', '2026-02-28T10:60'])(
    'rejects the impossible date or time %s',
    value => {
      expect(orgInputToInstant(value)).toBeNull()
    },
  )

  it('rejects a local time that a daylight-saving gap skips', () => {
    expect(orgInputToInstant('2026-03-08T02:30', 'America/New_York')).toBeNull()
  })
})
