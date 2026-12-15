import { describe, expect, it } from 'vitest'

import { lockSun } from './lockSun'

const at = (hour: number, minute = 0) => new Date(Date.UTC(2026, 5, 15, hour, minute))
const weather = { sunriseMs: +at(4), sunsetMs: +at(18), isDay: false }

function expectFade(from: number, to: number, values: number[]) {
  for (const value of values) {
    expect(value).toBeGreaterThan(from)
    expect(value).toBeLessThan(to)
  }
}

describe('lockSun', () => {
  it('fades through dawn and dusk, with gold peaking on the horizon', () => {
    const beforeDawn = lockSun(at(3, 40), weather)
    const sunrise = lockSun(at(4), weather)
    const afterDawn = lockSun(at(4, 20), weather)
    const beforeDusk = lockSun(at(17, 40), weather)
    const sunset = lockSun(at(18), weather)
    const afterDusk = lockSun(at(18, 20), weather)

    expectFade(0, 0.5, [beforeDawn.daylight, afterDusk.daylight])
    expectFade(0.5, 1, [afterDawn.daylight, beforeDusk.daylight])
    expectFade(0, 1, [beforeDawn.gold, afterDawn.gold, beforeDusk.gold, afterDusk.gold])
    expect(sunrise).toEqual({ daylight: 0.5, gold: 1, sun: 0, moon: 1, isDay: true })
    expect(sunset).toEqual({ daylight: 0.5, gold: 1, sun: 1, moon: 0, isDay: false })
    expect(lockSun(at(5), weather).gold).toBe(0)
    expect(lockSun(at(17), weather).gold).toBe(0)
  })

  it('moves the sun through full daylight and the moon through night despite stale weather flags', () => {
    expect(lockSun(at(11), weather)).toMatchObject({ daylight: 1, gold: 0, sun: 0.5, isDay: true })
    expect(lockSun(at(23), { ...weather, isDay: true })).toMatchObject({
      daylight: 0,
      gold: 0,
      moon: 0.5,
      isDay: false,
    })
  })

  it('keeps moon progress continuous through midnight and a forecast date refresh', () => {
    const previous = { sunriseMs: +at(-20), sunsetMs: +at(-6), isDay: false }
    const before = lockSun(at(23, 59), weather)
    const midnight = lockSun(at(24), weather)
    const after = lockSun(at(24, 1), weather)

    expect(midnight.moon).toBeCloseTo(0.6)
    expect(before.moon).toBeLessThan(midnight.moon)
    expect(after.moon).toBeGreaterThan(midnight.moon)
    expect(lockSun(at(0), previous)).toEqual(lockSun(at(0), weather))
  })

  it('keeps a solar arc that crosses midnight, including a sunset reported on the anchor date', () => {
    const overnight = { sunriseMs: +at(18), sunsetMs: +at(26), isDay: false }
    expect(lockSun(at(24), overnight)).toMatchObject({ daylight: 1, sun: 0.75, isDay: true })
    expect(lockSun(at(26), overnight)).toMatchObject({ sun: 1, moon: 0, isDay: false })
    expect(lockSun(at(24), { ...overnight, sunsetMs: +at(2) })).toEqual(lockSun(at(24), overnight))
  })

  it('uses the local clock when solar timestamps are missing, nonfinite, or degenerate', () => {
    const local = (hour: number) => new Date(2026, 5, 15, hour)
    for (const unusable of [
      undefined,
      null,
      { isDay: false },
      { sunriseMs: weather.sunriseMs, isDay: false },
      { ...weather, sunsetMs: NaN },
      { ...weather, sunsetMs: weather.sunriseMs },
      { ...weather, sunsetMs: +at(42) },
    ]) {
      expect(lockSun(local(6), unusable)).toMatchObject({ daylight: 0.5, sun: 0, isDay: true })
      expect(lockSun(local(12), unusable)).toMatchObject({ daylight: 1, sun: 0.5, isDay: true })
      expect(lockSun(local(18), unusable)).toMatchObject({ daylight: 0.5, moon: 0, isDay: false })
    }
  })

  it('uses the elapsed night between the neighboring local clock events', () => {
    // This date contains a DST jump in New York; the duration is 11 hours there.
    const dusk = new Date(2026, 2, 7, 18)
    const dawn = new Date(2026, 2, 8, 6)
    const middle = new Date((+dusk + +dawn) / 2)
    expect(lockSun(middle)).toMatchObject({ daylight: 0, moon: 0.5, isDay: false })
  })
})
