import { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { WeatherCondition, WeatherGlyph } from '@/components/WeatherCondition'
import { WorkforceCrewNames } from '@/components/WorkforceCrewNames'

import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import {
  api,
  apiErrorMessage,
  type ApprovalSummaryResponse,
  type ExpirySummary,
  type UnreadCountResponse,
  type WorkforceSnapshot,
} from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { weatherCategory, type LockWeather } from '@/lib/lockWeather'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIdentity } from '@/lib/useIdentity'
import { ledgerUnreadCountKey } from '@/lib/useLedgerUnreadCount'
import { formatWeatherNumber, useLocalWeather } from '@/lib/useLocalWeather'
import { scopedRoleOf } from '@/lib/scopedRole'
import { DEFAULT_IDLE_LOCK_SECONDS, LOCK_LAYOUTS } from '@/lib/useLockState'
import type { LockLayout } from '@/lib/useLockState'
import { useWorkforceGlance } from '@/lib/workforceGlance'

import { LockPasswordForm, type LockPasswordActions } from './LockPasswordForm'
import { PhoneLockScreen } from './PhoneLockScreen'
import { usePhoneLockScreen } from './usePhoneLockScreen'

import './LockOverlay.css'
import './PhoneLockScreen.css'

interface LockOverlayProps {
  onUnlocked: () => void
  onSignOut: () => void
}

function formatInstant(
  value: string | null | undefined,
  locale: string,
  timeZone: string,
): string | null {
  if (!value) return null
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    numberingSystem: 'latn',
    timeZone,
  }).format(new Date(value))
}

function formatRange(
  start: string | null | undefined,
  end: string | null | undefined,
  locale: string,
  timeZone: string,
): string | null {
  if (!start || !end) return null
  return `${formatInstant(start, locale, timeZone)} – ${formatInstant(end, locale, timeZone)}`
}

function TimeBlock({ now, isAr, phone = false }: {
  now: Date
  isAr: boolean
  phone?: boolean
}): React.JSX.Element {
  const locale = isAr ? 'ar-AE' : 'en-GB'
  const numberingSystem = phone ? 'latn' : undefined
  const time = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    numberingSystem,
  }).format(now)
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
        dir={phone ? 'ltr' : undefined}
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

function OperationsBlock({
  snapshot,
  currentShiftEnded,
  weather,
  digest,
  isAr,
}: {
  snapshot: WorkforceSnapshot | null
  currentShiftEnded: boolean
  weather: LockWeather | null
  digest: Array<{ key: 'approvals' | 'inbox' | 'expiry'; count: number }>
  isAr: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const locale = isAr ? 'ar-AE' : 'en-GB'
  const timeZone = snapshot?.timezone ?? 'Asia/Dubai'
  const category = weather ? weatherCategory(weather.weatherCode) : null
  const currentCrews = snapshot?.current_shift.crews
  const currentShiftCode = currentCrews?.length ? null : snapshot?.self?.shift_code?.trim()
  const currentShiftLabel = currentShiftCode ? t(`attendance.shift.${currentShiftCode}`, currentShiftCode) : null
  const currentRange = currentCrews?.length || currentShiftLabel ? null : formatRange(
    snapshot?.self?.scheduled_start_at ?? snapshot?.current_shift.starts_at,
    snapshot?.self?.scheduled_end_at ?? snapshot?.current_shift.ends_at,
    locale,
    timeZone,
  )
  const nextShift = snapshot?.next_shift
  const nextCrews = nextShift?.crews
  const nextShiftLabel = !nextCrews?.length && nextShift?.shift_code
    ? nextShift.shift_code.split(',').map((code) => code.trim()).filter(Boolean)
      .map((code) => t(`attendance.shift.${code}`, code)).join(' · ')
    : null
  const hasNextLabel = Boolean(nextCrews?.length || nextShiftLabel)
  const nextRange = hasNextLabel ? null : formatRange(
    nextShift?.starts_at, nextShift?.ends_at, locale, timeZone,
  )
  const nextStart = hasNextLabel ? formatInstant(nextShift?.starts_at, locale, timeZone) : null
  const nextStartParts = nextStart
    ? t('lockScreen.startsAt', { time: nextStart }).split(nextStart)
    : null
  const hasCurrentShift = !currentShiftEnded && Boolean(currentCrews?.length || currentShiftLabel || currentRange)
  const hasNextShift = hasNextLabel || nextRange !== null
  const hasShift = hasCurrentShift || hasNextShift
  const sectionCount = Number(hasShift) + Number(digest.length > 0) + Number(weather !== null)
  if (!hasShift && !weather && digest.length === 0) return null

  return (
    <section
      className="lock-operations"
      aria-label={t('lockScreen.glanceTitle')}
      data-sections={sectionCount}
    >
      {hasShift && (
        <div className="lock-shifts">
          {hasCurrentShift && (
            <div className="lock-metric">
              <span className="lock-eyebrow">{t('lockScreen.onDutyNow')}</span>
              <strong>
                {currentCrews?.length
                  ? <WorkforceCrewNames crews={currentCrews} isAr={isAr} />
                  : currentShiftLabel ? <bdi>{currentShiftLabel}</bdi>
                    : <bdi dir="ltr">{currentRange}</bdi>}
              </strong>
              <small>{t('lockScreen.currentShift')}</small>
            </div>
          )}
          {hasNextShift && (
            <div className="lock-metric">
              <span className="lock-eyebrow">{t('lockScreen.nextShift')}</span>
              <strong>
                {nextCrews?.length
                  ? <WorkforceCrewNames crews={nextCrews} isAr={isAr} />
                  : nextShiftLabel ? <bdi>{nextShiftLabel}</bdi>
                    : <bdi dir="ltr">{nextRange}</bdi>}
              </strong>
              {nextStartParts && nextStart && (
                <small>
                  {nextStartParts[0]}
                  <bdi dir="ltr">{nextStart}</bdi>
                  {nextStartParts[1]}
                </small>
              )}
            </div>
          )}
        </div>
      )}

      <DigestList digest={digest} />

      {weather && category && (
        <div className="lock-weather">
          <span className="lock-eyebrow">{t('lockScreen.weather.title')}</span>
          <div className="lock-weather-main">
            <strong>
              <bdi dir="ltr">{formatWeatherNumber(weather.temperatureC)}°</bdi>
            </strong>
            <WeatherGlyph category={category} isDay={weather.isDay} className="lock-weather-glyph" />
          </div>
          <span className="lock-weather-condition">
            <WeatherCondition category={category} location={weather.location} />
          </span>
          <small className="lock-weather-stats">
            <span>
              {t('lockScreen.weather.high')}{' '}
              <bdi dir="ltr">{formatWeatherNumber(weather.highC)}°</bdi>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {t('lockScreen.weather.low')}{' '}
              <bdi dir="ltr">{formatWeatherNumber(weather.lowC)}°</bdi>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {t('lockScreen.weather.humidity')}{' '}
              <bdi dir="ltr">{formatWeatherNumber(weather.humidity)}%</bdi>
            </span>
          </small>
        </div>
      )}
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
  const layout = LOCK_LAYOUTS.find((option) => option === user?.lock_layout) ?? 'band'

  useEffect(() => {
    const interval = window.setInterval(() => setNow(new Date()), 30_000)
    return () => window.clearInterval(interval)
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
      data-layout={phone ? undefined : layout}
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
          clock={<TimeBlock now={now} isAr={isAr} phone />}
          {...unlock}
        />
      ) : (
        <>
          <Dialog.Title className="sr-only">{t('lockScreen.title')}</Dialog.Title>
          <DesktopLockScreen
            now={now}
            layout={layout}
            {...unlock}
          />
        </>
      )}
    </Dialog.Content>
  )
}

function DesktopLockScreen({ layout, now, ...unlock }: LockPasswordActions & {
  layout: LockLayout
  now: Date
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const queryClient = useQueryClient()
  const { user } = useAuth()
  const scopedRole = scopedRoleOf(user)
  const fleet = scopedRole === 'fleet_reporter'
  const { identity } = useIdentity()
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const canViewLedger = has('ledger.view')
  const { snapshot, currentShiftEnded } = useWorkforceGlance(
    scopedRole !== null || capabilitiesLoading ? null : user, has,
  )
  const activityQuery = useQuery({
    queryKey: ['lock-screen', 'doc-activity'],
    queryFn: api.getMyDocumentActivity,
    enabled: !fleet,
    staleTime: 60_000,
    retry: false,
  })
  const weatherQuery = useLocalWeather(isAr)

  const email = user?.email
  const initials = (identity?.name_en?.[0] ?? email?.split('@')[0]?.[0] ?? '?').toUpperCase()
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
  const cheerMilestone = documentsToday !== undefined && documentsToday >= 5
  const shiftStart = snapshot?.self?.scheduled_start_at
  const shiftEnd = snapshot?.self?.scheduled_end_at
  let shiftRemainingMinutes: number | null = null
  if (shiftStart && shiftEnd) {
    const startMs = new Date(shiftStart).getTime()
    const endMs = new Date(shiftEnd).getTime()
    const nowMs = now.getTime()
    if (startMs <= nowMs && nowMs < endMs) {
      shiftRemainingMinutes = Math.ceil((endMs - nowMs) / 60_000)
    }
  }
  const shiftCountdown =
    shiftRemainingMinutes === null
      ? null
      : shiftRemainingMinutes >= 60
        ? t('lockScreen.cheer.shiftRemainingHours', {
            hours: Math.floor(shiftRemainingMinutes / 60),
            minutes: shiftRemainingMinutes % 60,
          })
        : t('lockScreen.cheer.shiftRemainingMinutes', { minutes: shiftRemainingMinutes })

  return (
    <>
      <div className="lock-frost" aria-hidden="true" />
      <div className="lock-shell">
        <TimeBlock now={now} isAr={isAr} />

        <LockPasswordForm {...unlock}>
          <Avatar className="lock-avatar">
            {identity?.photo_url && <AvatarImage src={identity.photo_url} alt="" />}
            <AvatarFallback>{initials}</AvatarFallback>
          </Avatar>
          <p className="lock-name">{displayName}</p>
          <p className="lock-welcome">{t('lockScreen.welcomeName', { name: displayName })}</p>
          <p className={`lock-cheer${cheerMilestone ? ' lock-cheer--milestone' : ''}`}>
            {cheerText}
          </p>
          {shiftCountdown && <p className="lock-cheer-shift">{shiftCountdown}</p>}
        </LockPasswordForm>

        <OperationsBlock
          snapshot={snapshot ?? null}
          currentShiftEnded={currentShiftEnded}
          weather={weatherQuery.data ?? null}
          digest={layout === 'console' ? [] : digest}
          isAr={isAr}
        />

        {layout === 'console' && digest.length > 0 && (
          <div className="lock-digest-strip">
            <DigestList digest={digest} />
          </div>
        )}
      </div>
    </>
  )
}
