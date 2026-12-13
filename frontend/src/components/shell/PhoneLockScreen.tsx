import { useLayoutEffect, useRef, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Lock, UserRound } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { WeatherCondition, WeatherGlyph } from '@/components/WeatherCondition'
import { useAuth } from '@/lib/authContext'
import { weatherCategory } from '@/lib/lockWeather'
import { formatWeatherNumber, useLocalWeather } from '@/lib/useLocalWeather'
import { useVisualViewportInset } from '@/lib/useVisualViewportInset'

import { BrandWordmark } from './BrandWordmark'
import { LockCompany } from './LockCompany'
import { LockPasswordForm, type LockPasswordActions } from './LockPasswordForm'

function keepControlInView(viewport: HTMLDivElement, control: HTMLElement): void {
  const visible = viewport.getBoundingClientRect()
  const rect = control.getBoundingClientRect()
  if (rect.top < visible.top || rect.bottom > visible.bottom) {
    control.scrollIntoView({ block: 'nearest' })
  }
}

export function PhoneLockScreen({ clock, ...unlock }: LockPasswordActions & {
  clock: ReactNode
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { user } = useAuth()
  const { viewportHeight, offsetTop } = useVisualViewportInset(true)
  const viewportRef = useRef<HTMLDivElement>(null)
  const isAr = i18n.language.startsWith('ar')
  const { data: weather } = useLocalWeather(isAr, user?.id)
  const category = weather && weatherCategory(weather.weatherCode)
  // The lock needs an account cue, not the mailbox address, photo, or job details.
  const name = (isAr ? user?.name_ar : user?.name_en) || user?.name_en || user?.name_ar
  const account = name || user?.email.split('@', 1)[0] || t('appBar.account')

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    const focused = document.activeElement
    if (viewport && focused instanceof HTMLElement && viewport.contains(focused)) {
      keepControlInView(viewport, focused)
    }
  }, [viewportHeight, offsetTop])

  return (
    <div
      ref={viewportRef}
      className="phone-lock-viewport"
      style={{ blockSize: viewportHeight ?? undefined, insetBlockStart: offsetTop }}
      onFocusCapture={(event) => keepControlInView(event.currentTarget, event.target)}
    >
      <div className="phone-lock-screen">
        <header className="phone-lock-face" data-night={weather?.isDay === false || undefined}>
          <div className="phone-lock-caption">
            <BrandWordmark tone="on-dark" className="phone-lock-wordmark" />
            <div className="phone-lock-status">
              <Lock aria-hidden="true" size={16} strokeWidth={1.7} />
              <Dialog.Title>{t('lockScreen.title')}</Dialog.Title>
            </div>
          </div>
          <div className="phone-lock-almanac">
            {clock}
            {weather && category && (
              <div className="phone-lock-weather">
                <WeatherGlyph category={category} isDay={weather.isDay} className="size-5 shrink-0" />
                <strong><bdi dir="ltr">{formatWeatherNumber(weather.temperatureC)}°</bdi></strong>
                <span><WeatherCondition category={category} location={weather.location} /></span>
              </div>
            )}
            <LockCompany />
          </div>
          <div className="phone-lock-horizon" aria-hidden="true">
            <svg viewBox="0 0 400 130" preserveAspectRatio="none">
              <path fill="var(--ridge-far)" d="M0 65 33 58 61 60 89 55 109 57 136 48 158 54 179 52 217 62 230 60 267 67 315 51 332 53 365 45 400 47V130H0Z" />
              <path fill="var(--ridge)" d="M0 44Q58 50 99 66T198 79Q314 54 400 68V130H0Z" />
              <path fill="var(--ridge-near)" d="M0 98Q90 81 157 86C262 95 309 48 400 50V130H0Z" />
              <path fill="var(--ridge-shadow)" d="M0 65C106 61 148 116 258 99S354 67 400 73V130H0Z" />
              <path fill="var(--surface)" d="M0 100C150 95 188 139 400 88V130H0Z" />
            </svg>
          </div>
        </header>
        <div className="phone-lock-access">
          <LockPasswordForm phone {...unlock}>
            <div className="phone-lock-account">
              <span className="phone-lock-account-icon" aria-hidden="true">
                <UserRound size={21} strokeWidth={1.7} />
              </span>
              <bdi>{account}</bdi>
            </div>
          </LockPasswordForm>
        </div>
      </div>
    </div>
  )
}
