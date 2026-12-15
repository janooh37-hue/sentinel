import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { WidgetFrame, WIDGET_SUPPORT } from '@/components/dashboard/WidgetFrame'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { Skeleton } from '@/components/ui/skeleton'
import { bidi } from '@/lib/bidi'
import { useCapabilities } from '@/lib/useCapabilities'
import { workforceAccessOptions, workforceSnapshotOptions } from '@/lib/workforceGlance'
import { durationText } from '@/pages/employees/attendance/attendanceModel'
import { AttendanceStatusDot } from '@/pages/employees/attendance/AttendanceStatusDot'
import { attendanceReasonLabel, attendanceStatusLabel, holidayLabel } from '@/pages/employees/attendance/attendanceStatusLabel'
import { useDashboardRuntime } from './dashboardWidgetContext'
import { derivePulseState, selfAttendance, type PulseState } from './workforcePulseState'
import type { WidgetProps } from './types'

function formatShiftTime(value: string | null | undefined, locale: string, timezone: string): string {
  if (!value) return '—'
  // Both schedule and punch instants arrive as UTC when the offset is omitted.
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value)
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    numberingSystem: 'latn',
    timeZone: timezone,
  }).format(new Date(hasOffset ? value : `${value}Z`))
}

const actionClass = `inline-flex min-h-11 items-center self-start rounded-sm ${WIDGET_SUPPORT} font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`

export function WorkforcePulseWidget({ tier }: WidgetProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { onOpenCoverage } = useDashboardRuntime()
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const canView = has('workforce.self.view') || has('workforce.dashboard.view')
  const accessQuery = useQuery({
    ...workforceAccessOptions(),
    enabled: canView,
  })
  const canRequestSnapshot = canView && accessQuery.data != null && accessQuery.data.workforce_access_tier !== 'none'
  const snapshotQuery = useQuery({
    ...workforceSnapshotOptions(),
    enabled: canRequestSnapshot,
    refetchInterval: (query) => query.state.data?.snapshot.self?.presence_state === 'on_duty' ? 60_000 : false,
    select: ({ snapshot }) => snapshot,
  })
  const state: PulseState | null = !capabilitiesLoading && (!canView || accessQuery.data?.workforce_access_tier === 'none')
    ? { kind: 'no_scope' }
    : accessQuery.data && snapshotQuery.data
      ? derivePulseState(accessQuery.data, snapshotQuery.data)
      : null
  const loading = capabilitiesLoading || (!state && !accessQuery.isError && !snapshotQuery.isError)
  const unknown = t('dashboard.workforcePulse.self.presence.unknown')
  const self = state?.kind === 'self' ? selfAttendance(state.snapshot) : null
  const holiday = holidayLabel(t, i18n.language, snapshotQuery.data?.self?.holiday_name)
  const selfLabel = self?.state === 'off' ? t('attendance.state.off')
    : self ? attendanceStatusLabel(t, self.state, { onSite: self.onSite, hasOut: !!self.out, leaveLabel: self.leaveLabel, corrected: self.corrected }) : unknown
  let message: { title: string; detail: string } | undefined
  if (state?.kind === 'no_scope') {
    message = { title: t('dashboard.workforcePulse.noScope.title'), detail: t('dashboard.workforcePulse.noScope.detail') }
  } else if (state?.kind === 'setup') {
    message = {
      title: t('dashboard.workforcePulse.setup.title', { missing: t(`dashboard.workforcePulse.setup.missing.${state.missing[0]}`) }),
      detail: t('dashboard.workforcePulse.setup.detail', { missing: state.missing.map((item) => t(`dashboard.workforcePulse.setup.missing.${item}`)).join(', ') }),
    }
  } else if (state?.kind === 'stale' || state?.kind === 'withheld') {
    message = { title: t(`dashboard.workforcePulse.${state.kind}.title`), detail: t(`dashboard.workforcePulse.${state.kind}.detail`) }
  }

  return (
    <WidgetFrame title={t('dashboard.widgets.workforce_pulse.title')}>
      {accessQuery.isError || snapshotQuery.isError ? (
        <DashboardAlert compact message={t('common.loadError')} onRetry={() => accessQuery.isError ? accessQuery.refetch() : snapshotQuery.refetch()} />
      ) : loading ? (
        <div className="space-y-2" aria-label={t('common.loading')}>
          <Skeleton className="h-7 w-1/2" />
          <Skeleton className="h-3 w-3/4" />
        </div>
      ) : message ? (
        <div role="status" className="space-y-1">
          <p className="text-[0.8em] font-semibold text-foreground">{message.title}</p>
          <p className={`${WIDGET_SUPPORT} text-muted-foreground`}>{message.detail}</p>
        </div>
      ) : state?.kind === 'aggregate' ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5" role="status">
          {state.snapshot.aggregate?.on_site != null && (
            <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5"><strong className="text-3xl font-semibold leading-none tabular-nums">{state.snapshot.aggregate.on_site}</strong><span className={`${WIDGET_SUPPORT} min-w-0`}>{t('dashboard.workforcePulse.metrics.onSite')}</span></p>
          )}
          {tier === 'glance' ? (
            <>
              <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-3xl font-semibold leading-none tabular-nums text-foreground"><span>{state.snapshot.current_shift.verified_coverage_percent == null ? unknown : `${state.snapshot.current_shift.verified_coverage_percent}%`}</span><span className="min-w-0 text-xs font-normal leading-snug text-muted-foreground">{t('dashboard.workforcePulse.metrics.coverage')}</span></p>
              <p className={`${WIDGET_SUPPORT} text-muted-foreground`}>{state.snapshot.current_shift.working == null ? unknown : t('dashboard.widgets.workforce_pulse.onDutyOf', { working: state.snapshot.current_shift.working, scheduled: state.snapshot.current_shift.scheduled })}</p>
            </>
          ) : (
            <>
              <dl className="grid grid-cols-2 gap-2 @[17rem]/widget:grid-cols-3">
                {[
                  [t('dashboard.workforcePulse.metrics.scheduled'), state.snapshot.current_shift.scheduled],
                  [t('dashboard.workforcePulse.metrics.working'), state.snapshot.current_shift.working ?? unknown],
                  [t('dashboard.workforcePulse.metrics.coverage'), state.snapshot.current_shift.verified_coverage_percent == null ? unknown : `${state.snapshot.current_shift.verified_coverage_percent}%`],
                ].map(([label, value]) => (
                  <div key={label} className="min-w-0">
                    <dd className="text-xl font-semibold tabular-nums text-foreground">{value}</dd>
                    <dt className={`${WIDGET_SUPPORT} text-muted-foreground`}>{label}</dt>
                  </div>
                ))}
              </dl>
              <p className={`${WIDGET_SUPPORT} text-muted-foreground`}>{t('dashboard.widgets.workforce_pulse.updated', { time: bidi(formatShiftTime(state.snapshot.as_of, i18n.language, state.snapshot.timezone)) })}</p>
            </>
          )}
          <button type="button" className={`${actionClass} mt-auto`} onClick={onOpenCoverage}>{t('dashboard.workforcePulse.openCoverage')}</button>
        </div>
      ) : state?.kind === 'self' ? (
        <div className="flex min-h-0 min-w-0 flex-col gap-1" role="status">
          <p className="sr-only">{t('dashboard.workforcePulse.self.heading')}</p>
          <p className="flex min-w-0 items-center gap-2 text-[0.9em] font-semibold text-foreground">
            {self && <AttendanceStatusDot state={self.state} onSite={self.onSite} corrected={self.corrected} />}
            <span className="min-w-0">{state.snapshot.self?.presence_state === 'unknown' || !state.snapshot.self?.presence_state ? unknown : selfLabel}</span>
          </p>
          <p className={`${WIDGET_SUPPORT} wrap-anywhere text-muted-foreground`}>{attendanceReasonLabel(t([
            `dashboard.workforcePulse.reasons.${state.snapshot.self?.reason_code?.toLowerCase()}`,
            `dashboard.widgets.workforce_pulse.reasons.${state.snapshot.self?.reason_code?.toLowerCase()}`,
            `attendance.review.reasons.${state.snapshot.self?.reason_code?.toLowerCase()}`,
            'dashboard.widgets.workforce_pulse.reasonUnknown',
          ]), state.snapshot.self?.reason_code, holiday)}</p>
          <dl className="grid grid-cols-3 gap-2 sm:gap-3">
            <div className="min-w-0"><dt className={`${WIDGET_SUPPORT} text-muted-foreground`}>{t('dashboard.workforcePulse.self.punchIn')}</dt><dd className="font-mono text-[1.1em] font-semibold tabular-nums"><bdi dir="ltr">{formatShiftTime(self?.in, i18n.language, state.snapshot.timezone)}</bdi></dd></div>
            <div className="min-w-0"><dt className={`${WIDGET_SUPPORT} text-muted-foreground`}>{t('dashboard.workforcePulse.self.punchOut')}</dt><dd className="font-mono text-[1.1em] font-semibold tabular-nums"><bdi dir="ltr">{formatShiftTime(self?.out, i18n.language, state.snapshot.timezone)}</bdi></dd></div>
            <div className="min-w-0">
              <dt className={`${WIDGET_SUPPORT} text-muted-foreground`}>{t('attendance.hours.total')}</dt>
              <dd className="font-mono text-[1.1em] font-semibold tabular-nums">
                <bdi dir="ltr">{durationText(self?.total.minutes ?? null)}</bdi>
                {self?.total.live && <span className={`${WIDGET_SUPPORT} block font-sans`}>{t('attendance.hours.live')}</span>}
              </dd>
            </div>
          </dl>
          {self?.out && (state.snapshot.self?.early_exit_minutes ?? 0) > 0 && (
            <p className={`${WIDGET_SUPPORT} text-warning`}>{t('attendance.hours.early', { minutes: state.snapshot.self?.early_exit_minutes })}</p>
          )}
          {tier !== 'glance' && (
            <p className={`${WIDGET_SUPPORT} mt-1 text-muted-foreground`}>
              {t('dashboard.workforcePulse.self.schedule')}{' '}
              <bdi dir="ltr">{formatShiftTime(state.snapshot.self?.scheduled_start_at, i18n.language, state.snapshot.timezone)} – {formatShiftTime(state.snapshot.self?.scheduled_end_at, i18n.language, state.snapshot.timezone)}</bdi>
            </p>
          )}
        </div>
      ) : (
        <p className="text-[0.75em] text-muted-foreground">{unknown}</p>
      )}
    </WidgetFrame>
  )
}
