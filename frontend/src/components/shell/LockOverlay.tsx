import { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { WeatherCondition, WeatherGlyph } from '@/components/WeatherCondition'
import { Lock } from 'lucide-react'

import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { DefaultAvatar } from '@/components/employees/DefaultAvatar'
import {
  api,
  apiErrorMessage,
  type ApprovalSummaryResponse,
  type ExpirySummary,
  type UnreadCountResponse,
} from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import type { LockWeather } from '@/lib/lockWeather'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIdentity } from '@/lib/useIdentity'
import { EMAIL_CAP } from '@/lib/paperAccess'
import { ledgerUnreadCountKey } from '@/lib/useLedgerUnreadCount'
import { formatWeatherNumber } from '@/lib/useLocalWeather'
import { scopedRoleOf } from '@/lib/scopedRole'
import { DEFAULT_IDLE_LOCK_SECONDS } from '@/lib/useLockState'

import { BrandWordmark } from './BrandWordmark'
import { LockCompany } from './LockCompany'
import { LockLandscape } from './LockLandscape'
import { LockSky } from './LockSky'
import { useLockSky, type Sky } from './useLockSky'
import { LockPasswordForm, type LockPasswordActions } from './LockPasswordForm'
import { PhoneLockScreen } from './PhoneLockScreen'
import { usePhoneLockScreen } from './usePhoneLockScreen'

import './LockOverlay.css'
import './PhoneLockScreen.css'

interface LockOverlayProps {
  onUnlocked: () => void
  onSignOut: () => void
}

function TimeBlock({ now, isAr, phone = false }: {
  now: Date
  isAr: boolean
  phone?: boolean
}): React.JSX.Element {
  const locale = isAr ? 'ar-AE' : 'en-GB'
  const numberingSystem = 'latn'
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  const date = new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    numberingSystem,
  }).format(now)
  const hijri = new Intl.DateTimeFormat(
    isAr ? 'ar-SA-u-ca-islamic-umalqura' : 'en-u-ca-islamic-umalqura',
    { day: 'numeric', month: 'long', year: 'numeric', numberingSystem },
  ).format(now)

  return (
    <div className={phone ? 'phone-lock-time' : 'lock-time-block'} aria-live="off">
      <time
        className={phone ? 'phone-lock-clock' : 'lock-clock'}
        dateTime={now.toISOString()}
        dir="ltr"
      >
        {time}
      </time>
      <div className={phone ? 'phone-lock-dates' : 'lock-dates'}>
        <span>{date}</span>
        <span>{hijri}</span>
      </div>
    </div>
  )
}

function DigestList({
  digest,
}: {
  digest: Array<{ key: 'approvals' | 'inbox' | 'expiry'; count: number }>
}): React.JSX.Element | null {
  const { t } = useTranslation()
  if (digest.length === 0) return null
  return (
    <div className="lock-digest" aria-label={t('lockScreen.whileAway')}>
      {digest.map((item) => (
        <div className="lock-digest-item" key={item.key}>
          <b>{item.count}</b>
          <span>{t(`lockScreen.digest.${item.key}`)}</span>
        </div>
      ))}
      <small>{t('lockScreen.detailsHidden')}</small>
    </div>
  )
}

function DesktopWeather({ weather, category, isDay }: {
  weather: LockWeather
  category: Sky['category']
  isDay: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <section className="lock-weather" aria-label={t('lockScreen.weather.title')}>
      <div className="lock-weather-main">
        <WeatherGlyph category={category} isDay={isDay} className="lock-weather-glyph" />
        <strong><bdi dir="ltr">{formatWeatherNumber(weather.temperatureC)}°</bdi></strong>
        <span><WeatherCondition category={category} location={weather.location} /></span>
      </div>
      <div className="lock-weather-stats">
        <span>{t('lockScreen.weather.high')} <bdi dir="ltr">{formatWeatherNumber(weather.highC)}°</bdi></span>
        <span>{t('lockScreen.weather.low')} <bdi dir="ltr">{formatWeatherNumber(weather.lowC)}°</bdi></span>
        <span>{t('lockScreen.weather.humidity')} <bdi dir="ltr">{formatWeatherNumber(weather.humidity)}%</bdi></span>
      </div>
    </section>
  )
}

// `aria-hidden` alone (unlike `inert`, the codebase's actual non-interactivity
// marker — see CapabilityGate.tsx) does not remove an element from the DOM
// focus order; only `hidden`/`inert` genuinely do. WordHandoffDialog's own
// ConfirmDialog is a *sibling* Radix Root, not nested, so both independently
// call the shared `hideOthers` — they legitimately end up mutually
// `aria-hidden` while both are open, well before the lock ever mounts. Since
// that pre-existing pattern is unrelated to this fix, restoration must not
// treat `aria-hidden` as disqualifying, or the only survivable target is
// wrongly rejected and focus silently drops to nothing.
function canReceiveRestoredFocus(element: HTMLElement | null): element is HTMLElement {
  return (
    element?.isConnected === true &&
    !element.hasAttribute('disabled') &&
    element.getAttribute('aria-disabled') !== 'true' &&
    element.closest('[hidden], [inert]') === null
  )
}

const OPEN_DIALOG_SELECTOR = '[role="dialog"][data-state="open"]'

function restoreSurvivingWorkflowFocus(previousFocus: HTMLElement | null): void {
  const activeElement =
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  const activeDialog = activeElement?.closest<HTMLElement>(OPEN_DIALOG_SELECTOR)
  if (activeDialog && !activeDialog.hasAttribute('data-lock-overlay')) return

  if (previousFocus !== document.body && canReceiveRestoredFocus(previousFocus)) {
    previousFocus.focus()
    if (document.activeElement === previousFocus) return
  }

  const openDialogs = document.querySelectorAll<HTMLElement>(OPEN_DIALOG_SELECTOR)
  for (let index = openDialogs.length - 1; index >= 0; index -= 1) {
    const dialog = openDialogs[index]
    if (
      !dialog.hasAttribute('data-lock-overlay') &&
      dialog.closest('[hidden], [inert]') === null
    ) {
      dialog.focus()
      return
    }
  }

  document.querySelector<HTMLElement>('#main-content')?.focus()
}

export function LockOverlay({ onUnlocked, onSignOut }: LockOverlayProps): React.JSX.Element {
  return (
    <Dialog.Root open modal onOpenChange={() => undefined}>
      <Dialog.Portal>
        <Dialog.Overlay className="lock-dialog-overlay" />
        <LockOverlayContent onUnlocked={onUnlocked} onSignOut={onSignOut} />
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function LockOverlayContent({ onUnlocked, onSignOut }: LockOverlayProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const phone = usePhoneLockScreen()
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => new Date())
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const successfulUnlockRef = useRef(false)
  const overlayRef = useRef<HTMLDivElement>(null)
  const { user } = useAuth()
  const idleSeconds = user?.idle_lock_seconds ?? DEFAULT_IDLE_LOCK_SECONDS

  useEffect(() => {
    let timer: number
    function sync() {
      window.clearTimeout(timer)
      if (document.hidden) return
      const current = new Date()
      setNow(current)
      timer = window.setTimeout(sync, 60_000 - current.getTime() % 60_000)
    }
    timer = window.setTimeout(sync, 60_000 - Date.now() % 60_000)
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('pageshow', sync)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('pageshow', sync)
    }
  }, [])

  async function submitPassword(): Promise<void> {
    setSubmitting(true)
    setError(null)
    try {
      await api.verifyAuthPassword(password)
      successfulUnlockRef.current = true
      onUnlocked()
    } catch (err) {
      setError(apiErrorMessage(err))
      setSubmitting(false)
    }
  }

  // The two layouts remount their forms. Keep the draft only for this lock session.
  const unlock: LockPasswordActions = {
    password,
    setPassword,
    showPassword,
    togglePassword: () => setShowPassword((visible) => !visible),
    error,
    submitting,
    onSubmitPassword: submitPassword,
    onSignOut,
    idleSeconds,
  }

  return (
    <Dialog.Content
      ref={overlayRef}
      className={phone ? 'lock-overlay lock-overlay--phone' : 'lock-overlay'}
      data-lock-overlay="true"
      dir={isAr ? 'rtl' : 'ltr'}
      onOpenAutoFocus={(event) => {
        previousFocusRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null
        event.preventDefault()
        const dialog = overlayRef.current
        const entry = dialog?.querySelector<HTMLElement>('[data-lock-focus]') ?? dialog
        // On a phone, announce the lock without opening the soft keyboard.
        entry?.focus({ preventScroll: true })
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        if (successfulUnlockRef.current) {
          restoreSurvivingWorkflowFocus(previousFocusRef.current)
        }
      }}
      onEscapeKeyDown={(event) => event.preventDefault()}
      onInteractOutside={(event) => event.preventDefault()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {phone ? (
        <PhoneLockScreen
          now={now}
          clock={<TimeBlock now={now} isAr={isAr} phone />}
          {...unlock}
        />
      ) : (
        <>
          <Dialog.Title className="sr-only">{t('lockScreen.title')}</Dialog.Title>
          <DesktopLockScreen now={now} {...unlock} />
        </>
      )}
    </Dialog.Content>
  )
}

function DesktopLockScreen({ now, ...unlock }: LockPasswordActions & { now: Date }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const queryClient = useQueryClient()
  const { user } = useAuth()
  const fleet = scopedRoleOf(user) === 'fleet_reporter'
  const { has } = useCapabilities()
  const canViewLedger = has(EMAIL_CAP)
  const { identity } = useIdentity()
  const activityQuery = useQuery({
    queryKey: ['lock-screen', 'doc-activity'],
    queryFn: api.getMyDocumentActivity,
    enabled: !fleet,
    staleTime: 60_000,
    retry: false,
  })
  const sky = useLockSky(now, isAr, user?.id)

  const email = user?.email
  const displayName = identity?.linked
    ? (isAr ? identity.name_ar : identity.name_en) ?? identity.name_en
    : email

  const digest = useMemo(() => {
    if (fleet) return []
    const items: Array<{ key: 'approvals' | 'inbox' | 'expiry'; count: number }> = []
    // #31 — the assignment-aware approvals summary replaced the old
    // `['books','awaiting']` signing-only query; cache key includes the
    // caller's id (see `useApprovalSummary`).
    const approvals = queryClient.getQueryData<ApprovalSummaryResponse>([
      'books', 'approval-summary', user?.id ?? 0,
    ])
    const unread = canViewLedger
      ? queryClient.getQueryData<UnreadCountResponse>(ledgerUnreadCountKey)
      : undefined
    const expiry = queryClient.getQueryData<ExpirySummary>(['expiry', 'summary'])
    if (approvals) items.push({ key: 'approvals', count: approvals.actionable_count })
    if (unread) items.push({ key: 'inbox', count: unread.count })
    if (expiry) items.push({ key: 'expiry', count: expiry.urgent })
    return items
  }, [canViewLedger, fleet, queryClient, user?.id])

  const documentsToday = fleet ? undefined : activityQuery.data?.documents_today
  const documentsWeek = fleet ? undefined : activityQuery.data?.documents_week
  const cheerText =
    documentsToday !== undefined && documentsToday > 0
      ? t('lockScreen.cheer.docsToday', { count: documentsToday })
      : documentsToday === 0 && documentsWeek !== undefined && documentsWeek > 0
        ? t('lockScreen.cheer.docsWeek', { count: documentsWeek })
        : t(
            now.getHours() >= 5 && now.getHours() <= 11
              ? 'lockScreen.cheer.morning'
              : now.getHours() >= 12 && now.getHours() <= 16
                ? 'lockScreen.cheer.afternoon'
                : 'lockScreen.cheer.evening',
          )

  return (
    <div className="lock-desktop">
      <LockSky sky={sky}><LockLandscape /></LockSky>
      <div className="lock-shell">
        <div className="lock-almanac">
          <BrandWordmark tone="on-dark" className="lock-wordmark" />
          <TimeBlock now={now} isAr={isAr} />
          {sky.weather && <DesktopWeather weather={sky.weather} category={sky.category} isDay={sky.sun.isDay} />}
          <LockCompany />
        </div>
        <div className="lock-access">
          <LockPasswordForm {...unlock}>
            <div className="lock-status" aria-hidden="true">
              <Lock size={16} />{t('lockScreen.title')}
            </div>
            <Avatar className="lock-avatar">
              {identity?.photo_url && <AvatarImage src={identity.photo_url} alt="" />}
              <AvatarFallback>
                <DefaultAvatar />
              </AvatarFallback>
            </Avatar>
            <bdi className="lock-name">{displayName}</bdi>
            <p className="lock-cheer">{cheerText}</p>
          </LockPasswordForm>
          <DigestList digest={digest} />
        </div>
      </div>
    </div>
  )
}
