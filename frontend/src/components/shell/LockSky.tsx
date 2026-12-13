import type { CSSProperties, ReactNode } from 'react'
import type { Sky } from './useLockSky'

import './LockSky.css'

function Orbit({ phase, light, moon = false }: { phase: number; light: number; moon?: boolean }) {
  // Keep the entire arc below the clock. A second, smaller arc runs at night.
  const x = 13 + 74 * phase
  const y = 34 - Math.sin(Math.PI * phase) * (moon ? 27 : 22)
  return (
    <div className="lock-orbit" style={{ transform: `translate(${x}%, ${y}%)`, opacity: light }}>
      <div className={moon ? 'lock-moon' : 'lock-sun'} />
    </div>
  )
}

export function LockSky({ sky: { sun, category }, children }: { sky: Sky; children: ReactNode }) {
  const wet = category === 'rain' || category === 'storm' || category === 'snow'
  const cloudy = wet || category === 'cloudy'
  const mist = category === 'fog' || category === 'dust'
  const light = wet ? 0.09 : mist ? 0.4 : cloudy ? 0.65 : 1
  // Fade the sun below the ridge before the moon rises on the other side.
  const sunlight = Math.min(1, Math.max(0, (sun.daylight - 0.25) * 4))
  const moonlight = Math.max(0, 1 - sun.daylight * 4)
  const palette = {
    '--day': `${sun.daylight * 100}%`,
    '--gold': `${sun.gold * 100}%`,
    '--night': 1 - sun.daylight,
  } as CSSProperties

  return (
    <div className="lock-sky" aria-hidden="true" data-weather={category} style={palette}>
      <div className="lock-stars" />
      <div className="lock-skyline">
        <Orbit phase={sun.sun} light={sunlight * light} />
        <Orbit phase={sun.moon} light={moonlight * light} moon />
        {cloudy && (
          <svg className="lock-clouds" viewBox="0 0 900 140" preserveAspectRatio="none" focusable="false">
            <path d="M0 51Q28 35 71 38Q92 16 137 26C158 3 240 2 266 32Q305 24 339 43Q399 44 425 55H0Z M482 42Q501 30 538 30C565 6 614 4 641 18Q705 -4 742 26Q787 18 812 38L900 47Z" />
            <path opacity=".63" d="M0 88Q76 68 144 78Q173 61 219 71Q250 60 284 82L365 91Z M310 68Q345 52 394 54Q427 26 475 46Q532 34 569 64L685 70Z M624 86Q649 71 705 72Q765 50 838 70Q876 69 900 81Z" />
          </svg>
        )}
        {children}
        {mist && <div className="lock-mist" />}
      </div>
      {wet && <div className="lock-precipitation" />}
    </div>
  )
}
