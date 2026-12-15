const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const TWILIGHT = 45 * MINUTE
const GOLDEN_HOUR = 60 * MINUTE

function clamp(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function smoothstep(value: number): number {
  const t = clamp(value)
  return t * t * (3 - 2 * t)
}

export interface LockSun {
  daylight: number
  gold: number
  sun: number
  moon: number
  isDay: boolean
}

export function lockSun(
  now: Date,
  weather?: { sunriseMs?: number; sunsetMs?: number; isDay: boolean } | null,
): LockSun {
  const time = now.getTime()
  const rise = weather?.sunriseMs ?? NaN
  const daylightMs = (weather?.sunsetMs ?? NaN) - rise
  const separation = Math.abs(daylightMs)
  let start: number
  let end: number
  let isDay: boolean

  if (separation > 0 && separation < DAY) {
    // A single forecast day is all we have. Repeat it in elapsed time so the
    // events stay anchored to the forecast location, not the browser's zone.
    const sunrise = rise + Math.floor((time - rise) / DAY) * DAY
    const sunset = sunrise + (daylightMs > 0 ? daylightMs : daylightMs + DAY)
    isDay = time < sunset
    start = isDay ? sunrise : sunset
    end = isDay ? sunset : sunrise + DAY
  } else {
    const local = new Date(now)
    const sunrise = local.setHours(6, 0, 0, 0)
    const sunset = local.setHours(18, 0, 0, 0)
    isDay = time >= sunrise && time < sunset
    if (isDay) {
      start = sunrise
      end = sunset
    } else if (time < sunrise) {
      start = local.setDate(local.getDate() - 1)
      end = sunrise
    } else {
      start = sunset
      local.setDate(local.getDate() + 1)
      end = local.setHours(6, 0, 0, 0)
    }
  }

  const duration = end - start
  const elapsed = time - start
  const distance = Math.min(elapsed, end - time)
  const twilight = smoothstep(distance / Math.min(TWILIGHT, duration / 2))
  const progress = clamp(elapsed / duration)
  // Keep the other body on the appropriate horizon through twilight. Move
  // it to the opposite horizon only when hidden, halfway through this arc.
  const resting = progress < 0.5 ? 1 : 0
  return {
    daylight: 0.5 + (isDay ? 0.5 : -0.5) * twilight,
    gold: 1 - smoothstep(distance / GOLDEN_HOUR),
    sun: isDay ? progress : resting,
    moon: isDay ? resting : progress,
    isDay,
  }
}
