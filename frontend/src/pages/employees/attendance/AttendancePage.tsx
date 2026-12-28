/**
 * AttendancePage — `/employees/attendance`.
 *
 * One day, one toolbar, three views. Register, Board and Timeline are
 * projections of a single `GET /workforce/attendance/day` payload, which is why
 * switching them costs no request and needs no route.
 *
 * Keyboard: ← / → change day, 1–4 pick a shift, `/` focuses search.
 */

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Clock3 } from 'lucide-react'
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Trans, useTranslation } from 'react-i18next'
import { useNavigate, useSearchParams } from 'react-router-dom'

import { EmployeesSectionTabs } from '@/components/employees/EmployeesSectionTabs'
import { Button } from '@/components/ui/button'
import { siteToday } from '@/components/employees/useAttendanceAttention'
import { api, ApiError, apiErrorMessage, type AttendancePeriodParams, type AttendancePeriodRegister, type SessionUser } from '@/lib/api'
import { AUTH_KEY } from '@/lib/authContext'
import { unitOptions } from '@/lib/dutyUnits'
import { useCapabilities } from '@/lib/useCapabilities'
import { pickEmployeeName } from '@/lib/employeeName'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { searchKey } from '@/lib/searchKey'
import { toast } from '@/lib/toast'
import { canViewAttendanceRoster } from '@/lib/workforceAttendance'
import { addDays } from '@/pages/employees/companyStats/companyStatsModel'
import { StatsPeriodLabel } from '@/pages/employees/companyStats/PeriodSummary'
import { lostAccess } from '@/pages/employees/useScopedRead'

import { AttentionQueue } from './AttentionQueue'
import { AttendanceCorrectionProvider } from './AttendanceCorrectionEntry'
import { AttendanceReviewCases, useAttendanceCorrection } from './attendanceCorrectionContext'
import { AttendanceStateFilter } from './AttendanceStateFilter'
import { AttendancePrintSheet } from './AttendancePrintSheet'
import { DEFAULT_PERIOD_PRESET, parsePeriod, writePeriod, type AttendancePeriod } from './attendancePeriod'
import { AttendanceToolbar } from './AttendanceToolbar'
import type { AttendanceView, DayStripEntry, RegisterFile } from './AttendanceToolbar'
import { BoardView } from './BoardView'
import { OnSiteNowSummary } from './OnSiteNowSummary'
import { PeriodRegisterView } from './PeriodRegisterView'
import { attendancePrintFilename } from './printFilename'
import { RegisterView } from './RegisterView'
import { TimelineView } from './TimelineView'
import type { AttendanceFilter, AttendanceRow } from './attendanceModel'
import {
  applyAttendanceFilter,
  EMPTY_FILTER,
  isAttendanceAssignment,
  isAttendanceShift,
  isFilterActive,
  isWindowOpen,
  matchesCompany,
  needsDecision,
  orderedShifts,
  parseAttendanceFilter,
  parseCompany,
  rowState,
  shiftCounts,
  shiftIsoDate,
  siteTimeWithDay,
  STATE_CHIP_ORDER,
  stateCounts,
  writeAttendanceFilter,
} from './attendanceModel'

const VIEWS: readonly AttendanceView[] = ['register', 'board', 'timeline']
const SHIFT_KEYS: readonly string[] = ['morning', 'noon', 'night', 'office_day', 'friday_duty']
const STRIP_DAYS = 7

function isView(value: string | null): value is AttendanceView {
  return value !== null && (VIEWS as readonly string[]).includes(value)
}

export function AttendancePage(): React.JSX.Element {
  return (
    <AttendanceCorrectionProvider>
      <AttendancePageBody />
    </AttendanceCorrectionProvider>
  )
}

const REGISTER_CHANGED = 'REGISTER_CHANGED'
const ACCOUNT_CHANGED = 'ACCOUNT_CHANGED'

function AttendancePageBody(): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()

  const today = siteToday()
  const operationalDate = params.get('date') ?? today
  const shift = params.get('shift')
  const shiftCode = isAttendanceShift(shift) ? shift : null
  const view: AttendanceView = isView(params.get('view')) ? (params.get('view') as AttendanceView) : 'register'
  const company = parseCompany(params)
  const period = useMemo(() => parsePeriod(params, today), [params, today])
  const filter = useMemo(() => {
    const parsed = parseAttendanceFilter(params, { isToday: operationalDate === today })
    // A period has nobody "on site now": a link that carries the filter must not declare it.
    return period ? { ...parsed, who: null } : parsed
  }, [params, operationalDate, period, today])
  const filterActive = isFilterActive(filter)
  const attentionAnchorId = useId()
  const attentionTargetId = useId()
  const [search, setSearch] = useState('')
  const [reviewDate, setReviewDate] = useState<string | null>(null)
  const reviewingDay = reviewDate === operationalDate
  const { viewEvidence, overlayOpen } = useAttendanceCorrection()
  const { has } = useCapabilities()
  const canReview = canViewAttendanceRoster(has)
  // The router commits search-param updates in a transition, so its updater
  // receives the params of the last render: a second change made before that
  // render lands (Absent, then a company) would overwrite the first. Chain
  // updates on the newest params until the router has committed them.
  const pendingParams = useRef<URLSearchParams | null>(null)
  useEffect(() => {
    pendingParams.current = null
  }, [params])
  const updateParams = useCallback(
    (update: (base: URLSearchParams) => URLSearchParams) => {
      setParams(
        (previous) => {
          const next = update(new URLSearchParams(pendingParams.current ?? previous))
          pendingParams.current = next
          return next
        },
        { replace: true },
      )
    },
    [setParams],
  )
  const onPeriodChange = useCallback((patch: Partial<AttendancePeriod> | null) => {
    updateParams((base) => {
      const current = parsePeriod(base, today)
      if (patch === null) return writePeriod(base, null)
      const preset = patch.range ? 'custom' : patch.preset ?? current?.preset ?? DEFAULT_PERIOD_PRESET
      const seed = current ?? parsePeriod(new URLSearchParams({ period: DEFAULT_PERIOD_PRESET }), today)
      return writePeriod(base, { preset, range: patch.range ?? seed!.range })
    })
  }, [today, updateParams])
  const setParam = useCallback(
    (key: string, value: string | null) => {
      updateParams((next) => {
        if (value === null) next.delete(key)
        else next.set(key, value)
        return next
      })
    },
    [updateParams],
  )
  const onDateChange = useCallback((iso: string) => setParam('date', iso >= today ? null : iso), [setParam, today])
  // A patch, not a whole filter: merged onto the newest params, a tier change
  // cannot resurrect another tier's previous value.
  const patchFilter = useCallback((patch: Partial<AttendanceFilter>) => {
    updateParams((base) => writeAttendanceFilter(base, {
      ...parseAttendanceFilter(base, { isToday: operationalDate === today }),
      ...patch,
    }))
  }, [operationalDate, today, updateParams])
  // Apply only the chips that changed: a second click can land before the first
  // one renders, and its list would still miss the first state.
  const changeStates = useCallback((states: AttendanceFilter['states']) => {
    const toggled = STATE_CHIP_ORDER.filter((state) => states.includes(state) !== filter.states.includes(state))
    updateParams((base) => {
      const latest = parseAttendanceFilter(base, { isToday: operationalDate === today })
      return writeAttendanceFilter(base, {
        ...latest,
        states: STATE_CHIP_ORDER.filter((state) => latest.states.includes(state) !== toggled.includes(state)),
      })
    })
  }, [filter.states, operationalDate, today, updateParams])
  const clearFilters = useCallback(() => patchFilter(EMPTY_FILTER), [patchFilter])

  // Drop unsupported URL values, including today's on-site bucket on a past day.
  useEffect(() => {
    const canonical = writeAttendanceFilter(params, filter)
    if (!shiftCode) canonical.delete('shift')
    if (!company) canonical.delete('company')
    if (canonical.toString() !== params.toString()) setParams(canonical, { replace: true })
  }, [company, filter, params, setParams, shiftCode])

  // Refresh the evidence and the shared elapsed-time clock together, only while the page is
  // visible. Older days too: late punches reach them, and the day says how fresh BioTime is.
  const refresh = 60_000
  const dayQuery = useQuery({
    queryKey: ['attendance-day', operationalDate] as const,
    // A late answer from a day we left must not enter the cache as the newest mirror reading.
    queryFn: ({ signal }) => api.listAttendanceDay({ operational_date: operationalDate, limit: 500 }, signal),
    enabled: canReview && !period,
    staleTime: 30_000,
    refetchInterval: refresh,
  })

  // The attention queue covers the whole day; shift only filters the register.
  const exceptionsQuery = useQuery({
    queryKey: ['attendance-exceptions', operationalDate] as const,
    queryFn: () => api.listAttendanceExceptions({ operational_date: operationalDate, limit: 500 }),
    refetchInterval: refresh,
    enabled: canReview && !period,
  })

  // The server filters a period: it can hold thousands of rows, and Print, PDF
  // and Excel must all carry every matching one.
  const deferredSearch = useDeferredValue(search.trim())
  const scopeParams = {
    ...(filter.states.length > 0 && { state: filter.states.join(',') }),
    ...(filter.corrected && { corrected: true }),
    ...(shiftCode && { shift_code: shiftCode }),
    ...(company && { duty_unit: company }),
    ...(deferredSearch && { search: deferredSearch }),
  }
  const periodParams: AttendancePeriodParams = {
    from_date: period?.range.from ?? operationalDate, to_date: period?.range.to ?? operationalDate, ...scopeParams,
  }
  const client = useQueryClient()
  // Scope can change between visits: reopening the page never starts from the last one's rows.
  const [visit] = useState(() => performance.now())
  const periodKey = ['attendance-period', visit, periodParams] as const
  const periodQuery = useQuery({
    queryKey: periodKey,
    queryFn: async (): Promise<(AttendancePeriodRegister & { judgedAt: number }) | ApiError> => {
      try {
        // Rows kept while the next filter loads are still judged by their own time.
        return { ...await api.getAttendancePeriod(periodParams), judgedAt: Date.now() }
      } catch (error) {
        if (!lostAccess(error)) throw error
        // A thrown refusal would leave the rows cached, and Ctrl+P would still print them.
        for (const key of ['attendance-period', 'attendance-day', 'attendance-exceptions']) {
          client.removeQueries({ queryKey: [key], type: 'inactive' })
        }
        return error
      }
    },
    enabled: canReview && period !== null,
    placeholderData: keepPreviousData,
    gcTime: 0,
    refetchInterval: ({ state }) => state.data instanceof ApiError ? false : refresh,
  })
  const refused = period !== null && periodQuery.data instanceof ApiError
  const periodData = period && !(periodQuery.data instanceof ApiError) ? periodQuery.data : undefined
  const judgedAt = periodData?.judgedAt ?? 0
  const periodNow = useMemo(() => new Date(judgedAt), [judgedAt])
  const query = period ? periodQuery : dayQuery
  const printable = query.isSuccess && !query.isPlaceholderData && !refused

  // The cached day has nothing to say about a period, even while the period has no answer.
  const dayData = period ? undefined : dayQuery.data
  const exceptionData = period ? undefined : exceptionsQuery.data
  const allRows = useMemo<AttendanceRow[]>(() => dayData?.items.filter(isAttendanceAssignment) ?? [], [dayData])
  const exceptions = useMemo(() => exceptionData?.items.filter(isAttendanceAssignment), [exceptionData])
  // Judge against the instant the payload was produced: counts and rows must
  // never disagree about whether a window had opened.
  // `dataUpdatedAt` is 0 until the first payload arrives, and the page renders
  // its loading state in that window, so this value is never read early.
  const now = useMemo(() => new Date(dayQuery.dataUpdatedAt), [dayQuery.dataUpdatedAt])
  const anyWindowOpen = useMemo(() => isWindowOpen(allRows, now), [allRows, now])

  const companies = useMemo(() => {
    const options = unitOptions(allRows)
    if (company && !options.includes(company)) options.push(company)
    return options
  }, [allRows, company])

  const companyRows = useMemo(
    () => company ? allRows.filter((row) => matchesCompany(row, company)) : allRows,
    [allRows, company],
  )
  const needle = searchKey(search)
  // Shift buttons show the cost of switching: company and search apply, but
  // the current shift doesn't narrow the counts for the other shifts.
  const shiftCountRows = useMemo(() => {
    if (!needle) return companyRows
    return companyRows.filter((row) => {
      const name = pickEmployeeName(
        { name_en: row.name_en, name_ar: row.name_ar ?? null },
        i18n.language,
      )
      return (
        searchKey(name).includes(needle) ||
        searchKey(row.employee_id).includes(needle) ||
        searchKey(row.duty_post ?? '').includes(needle)
      )
    })
  }, [companyRows, i18n.language, needle])
  const matchesShift = useCallback((row: AttendanceRow) => row.shift_code === shiftCode, [shiftCode])
  const scopedRows = useMemo(
    () => shiftCode ? shiftCountRows.filter(matchesShift) : shiftCountRows,
    [matchesShift, shiftCode, shiftCountRows],
  )
  const filteredRows = useMemo(() => applyAttendanceFilter(scopedRows, filter, { now }), [scopedRows, filter, now])
  const dayCounts = useMemo(() => stateCounts(scopedRows, filter, { now }), [scopedRows, filter, now])
  const counts = periodData?.counts ?? dayCounts
  const dayShiftCounts = useMemo(() => shiftCounts(shiftCountRows, { now }), [shiftCountRows, now])
  const dayShifts = useMemo(() => orderedShifts(allRows.map((row) => row.shift_code ?? '—')), [allRows])
  const shownRows = periodData?.items ?? filteredRows
  const dayPeople = useMemo(() => new Set(filteredRows.map((row) => row.employee_id)).size, [filteredRows])
  const peopleShown = periodData?.people ?? dayPeople
  const matched = periodData?.matched ?? filteredRows.length
  const searchEmptiedScope = scopedRows.length === 0 && needle.length > 0 &&
    (shiftCode ? companyRows.some(matchesShift) : companyRows.length > 0)

  const decisionIds = useMemo(() => new Set(exceptions
    ? exceptions.map((item) => item.case_id)
    : allRows.filter((row) => needsDecision(rowState(row, { now }))).map((row) => row.case_id)),
  [allRows, exceptions, now])
  const attention = decisionIds.size
  const outside = useMemo(() => {
    let hidden = decisionIds.size
    for (const row of filteredRows) if (decisionIds.has(row.case_id)) hidden--
    return hidden
  }, [decisionIds, filteredRows])

  const dayStrip = useMemo<DayStripEntry[]>(() => {
    const entries: DayStripEntry[] = []
    for (let offset = STRIP_DAYS - 1; offset >= 0; offset -= 1) {
      const iso = shiftIsoDate(operationalDate, -offset)
      const [year, month, day] = iso.split('-').map(Number)
      const at = new Date(year, (month ?? 1) - 1, day ?? 1)
      entries.push({
        iso,
        weekday: at.toLocaleDateString(i18n.language, { weekday: 'short' }),
        label: at.toLocaleDateString(i18n.language, { day: '2-digit', month: 'short' }),
        // Only the loaded day knows its own exception count; the rest render as
        // a neutral bar rather than a number this page has not fetched.
        exceptions: iso === operationalDate ? attention : null,
        total: iso === operationalDate ? allRows.length : 0,
      })
    }
    return entries
  }, [allRows.length, attention, i18n.language, operationalDate])

  const openEmployee = useCallback(
    (employeeId: string) => {
      navigate(`/employees/${encodeURIComponent(employeeId)}?tab=attendance`)
    },
    [navigate],
  )

  // ← / → change the day, 1–4 pick a shift (day only), `/` searches, Esc clears attendance filters.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || !canReview || overlayOpen ||
        document.querySelector('[role="dialog"]:not([hidden]), [role="alertdialog"]:not([hidden])')) return
      const target = event.target as HTMLElement | null
      if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable ||
        target.closest('[contenteditable]:not([contenteditable="false"])'))) return
      if (event.key === '/') {
        event.preventDefault()
        document.querySelector<HTMLInputElement>('input[type="search"]')?.focus()
      } else if (event.key === 'Escape' && filterActive) {
        event.preventDefault()
        clearFilters()
      } else if (period) return
      else if (event.key === 'ArrowLeft') onDateChange(shiftIsoDate(operationalDate, -1))
      else if (event.key === 'ArrowRight') {
        if (operationalDate < today) onDateChange(shiftIsoDate(operationalDate, 1))
      } else if (['1', '2', '3', '4', '5'].includes(event.key)) {
        const code = SHIFT_KEYS[Number(event.key) - 1]
        setParam('shift', shiftCode === code ? null : code)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canReview, clearFilters, filterActive, onDateChange, operationalDate, overlayOpen, period, setParam, shiftCode, today])

  // Search is not in the address, so both together say which register is on screen.
  const selection = `${params}\n${search}`
  const currentSelection = useRef(selection)
  useEffect(() => {
    currentSelection.current = selection
  }, [selection])
  const download = useMutation({
    mutationFn: async (file: RegisterFile) => {
      const language = i18n.language.startsWith('ar') ? 'ar' as const : 'en' as const
      const name = attendancePrintFilename({ rows: shownRows, operationalDate, shiftCode, period: periodData?.period })
      const account = client.getQueryData<SessionUser | null>(AUTH_KEY)?.id
      const save = (blob: Blob, filename: string): void => {
        // The answer can arrive after a sign-out, even after someone else signed in.
        if (client.getQueryData<SessionUser | null>(AUTH_KEY)?.id !== account) throw new Error(ACCOUNT_CHANGED)
        saveOrShareBlob(blob, filename)
      }
      if (file === 'xlsx') {
        // The day page filters people and names itself; send exactly its rows.
        const chosen = !period && (filter.who !== null || needle)
        const { blob, filename } = await api.fetchAttendancePeriodExport({
          ...(chosen ? { ...periodParams, search: undefined, case_ids: filteredRows.map((row) => row.case_id).join(',') } : periodParams),
          language,
        }, `${name}.xlsx`)
        save(blob, filename)
        return
      }
      // The server prints what it is sent, so read the register again: the viewer's scope may
      // have changed since these rows arrived.
      const key = period ? periodKey : ['attendance-day', operationalDate]
      const before = client.getQueryState(key)?.dataUpdateCount ?? 0
      const fresh = await query.refetch()
      if (fresh.data instanceof ApiError) throw fresh.data
      if (!fresh.isSuccess) throw fresh.error
      // A cancelled read resolves with the old rows.
      if (fresh.fetchStatus !== 'idle' || (client.getQueryState(key)?.dataUpdateCount ?? 0) <= before) {
        throw new Error(REGISTER_CHANGED)
      }
      // The new rows reach the sheet in a later task.
      await new Promise((resolve) => { setTimeout(resolve) })
      const sheet = document.querySelector('.print-attendance')
      if (!sheet || currentSelection.current !== selection) throw new Error(REGISTER_CHANGED)
      // The very sheet «Print» prints, printed by the server's browser. The events stamp it with
      // the present time, as the print dialog does, and then restore the page title.
      flushSync(() => { window.dispatchEvent(new Event('beforeprint')) })
      const html = sheet.outerHTML
      window.dispatchEvent(new Event('afterprint'))
      save(await api.attendanceRegisterPdf({ html, lang: language }), `${name}.pdf`)
    },
    onMutate: () => toast.loading(t('attendance.toolbar.exporting')),
    onSuccess: (_result, _file, id) => toast.success(t('attendance.toolbar.exported'), { id }),
    onError: (error, _file, id) => {
      if (error.message === ACCOUNT_CHANGED) {
        toast.dismiss(id)
        return
      }
      if (lostAccess(error)) {
        // Withhold every row at once; the server then says what the viewer may still read.
        for (const key of ['attendance-period', 'attendance-day', 'attendance-exceptions']) {
          void client.resetQueries({ queryKey: [key] })
        }
      }
      toast.error(error.message === REGISTER_CHANGED ? t('attendance.toolbar.changed') : apiErrorMessage(error), { id })
    },
  })

  const body = (): React.JSX.Element => {
    if (query.isPending) {
      return (
        <p role="status" className="mt-6 text-center text-[0.85em] text-muted-foreground">
          {t('common.loading', 'Loading…')}
        </p>
      )
    }
    if (query.isError || refused) {
      return (
        <div role="alert" className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-hairline bg-surface p-4 text-sm">
          <p>{t('attendance.loadFailed')}</p>
          <Button variant="secondary" size="sm" onClick={() => void query.refetch()}>
            {t('common.retry')}
          </Button>
        </div>
      )
    }
    if (periodData?.limited) {
      return (
        <p className="mt-4 rounded-2xl border border-hairline bg-surface p-6 text-center text-sm text-muted-foreground">
          {t('attendance.results.tooMany', { rows: periodData.matched })}
        </p>
      )
    }
    if (shownRows.length === 0) {
      const noFilterMatches = periodData ? periodData.total > 0 : scopedRows.length > 0
      return (
        <div className="mt-4 flex min-h-56 flex-col items-center justify-center gap-3 rounded-2xl border border-hairline bg-surface p-6 text-center">
          <p className="text-[0.85em] text-muted-foreground">
            {t(noFilterMatches ? 'attendance.results.empty' : 'attendance.empty')}
          </p>
          {noFilterMatches ? (
            <button
              type="button"
              onClick={clearFilters}
              className="min-h-[44px] rounded-md border px-3 text-[0.8em] font-medium hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              {t('attendance.filter.clear')}
            </button>
          ) : searchEmptiedScope || (periodData && needle) ? (
            <button
              type="button"
              onClick={() => setSearch('')}
              className="min-h-[44px] rounded-md border px-3 text-[0.8em] font-medium hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              {t('attendance.results.clearSearch')}
            </button>
          ) : !anyWindowOpen && allRows.length > 0 ? (
            <p className="text-[0.78em] text-faint">{t('attendance.notStartedHint')}</p>
          ) : null}
        </div>
      )
    }
    if (periodData) {
      return (
        <PeriodRegisterView
          rows={periodData.items}
          input={{ now: periodNow }}
          onOpenEmployee={openEmployee}
        />
      )
    }
    if (view === 'board') {
      return <BoardView rows={filteredRows} now={now} operationalDate={operationalDate} onOpenEmployee={openEmployee} />
    }
    if (view === 'timeline') {
      return <TimelineView rows={filteredRows} now={now} operationalDate={operationalDate} onOpenEmployee={openEmployee} />
    }
    return (
      <RegisterView
        rows={filteredRows}
        now={now}
        operationalDate={operationalDate}
        onOpenEmployee={openEmployee}
      />
    )
  }

  // One mirror feeds every day, so the line keeps its newest answer: while another day loads,
  // and when a day comes back from the cache with an older one.
  const [source, setSource] = useState<{ at: number; through: string | null } | null>(null)
  const answer = query.isPending || query.isPlaceholderData ? null : query.isError
    ? { at: query.errorUpdatedAt, through: null }
    : { at: query.dataUpdatedAt, through: (period ? periodData : dayQuery.data)?.punches_fresh_through ?? null }
  if (answer && (!source || answer.at > source.at || (answer.at === source.at && answer.through !== source.through))) {
    setSource(answer)
  }

  if (!canReview) return null

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      {/* shrink-0: this is a flex item in a column whose sibling is tall, and
          without it the band collapses to a few pixels and swallows the page
          title, the Arabic label and the section tabs. */}
      {/* The whole screen tree is print-hidden: the paper is the dedicated
          sheet below, not this layout. A named `@page` forces a break, so any
          in-flow box left visible beside it costs a blank sheet — the same
          hazard documented in index.css and guarded for the Toaster in App. */}
      <section
        data-print-hide
        className="relative shrink-0 overflow-hidden pt-[18px] text-white"
        style={{ background: 'var(--hero-grad)' }}
      >
        <div aria-hidden className="absolute -end-[60px] -top-[130px] h-[300px] w-[300px] rounded-full bg-white/[.05]" />
        <div className="relative mx-auto max-w-[1400px] px-8">
          <div className="text-[0.7em] font-semibold uppercase tracking-[.2em] opacity-[.62]">
            {t('employees.lookup.eyebrow')}
          </div>
          <h1 className="mt-1.5 flex items-baseline gap-2.5 text-[1.45em] font-bold tracking-[-0.01em]">
            {t('attendance.title')}
            {/* The Arabic echo serves English readers; in Arabic it would
                repeat the title word for word. */}
            {i18n.language.startsWith('ar') ? null : (
              <span dir="rtl" className="isolate-bidi text-[0.74em] font-normal opacity-[.72]">
                {t('attendance.titleAr')}
              </span>
            )}
          </h1>
          <p className="mt-1 text-[0.8em] opacity-[.76]">
            {periodData ? <StatsPeriodLabel period={periodData.period} /> : !period && t('attendance.subtitle', { date: operationalDate })}
          </p>
          {/* Blank until the first answer: "unknown" is an answer. */}
          <p className="mt-1 flex min-h-[1.5em] items-center gap-1.5 text-[0.7em] opacity-[.76]">
            {source && (
              <>
                <Clock3 aria-hidden className="h-3.5 w-3.5 shrink-0" />
                <span className="isolate-bidi">
                  {source.through
                    ? t('attendance.source.through', { through: siteTimeWithDay(source.through, today, i18n.language) })
                    : t('attendance.source.unknown')}
                </span>
              </>
            )}
          </p>
        </div>
        <div className="mt-3.5">
          <EmployeesSectionTabs attentionCount={attention} />
        </div>
      </section>

      <div className="mx-auto w-full max-w-[1400px] px-3 sm:px-8 pb-10 pt-4" data-print-hide>
        <AttendanceToolbar
          operationalDate={operationalDate}
          today={today}
          dayStrip={dayStrip}
          period={period}
          closedThrough={addDays(today, -1)}
          // The chosen shift and company stay listed when nothing matches, so they can be cleared.
          shifts={period ? orderedShifts([...Object.keys(periodData?.shifts ?? {}), ...(shiftCode ? [shiftCode] : [])]) : dayShifts}
          counts={periodData?.shifts ?? dayShiftCounts}
          shiftCode={shiftCode}
          company={company}
          companies={period ? [...new Set([...(periodData?.companies ?? []), ...(company ? [company] : [])])] : companies}
          view={view}
          search={search}
          onDateChange={onDateChange}
          onPeriodChange={onPeriodChange}
          onShiftChange={(code) => setParam('shift', code)}
          onCompanyChange={(next) => setParam('company', next)}
          onViewChange={(next) => setParam('view', next === 'register' ? null : next)}
          onSearchChange={setSearch}
          onPrint={printable && !periodData?.limited ? () => window.print() : undefined}
          onDownload={printable && matched > 0 && !download.isPending ? download.mutate : undefined}
        />

        {!period && dayQuery.isSuccess && (
          <OnSiteNowSummary
            rows={scopedRows}
            now={now}
            operationalDate={operationalDate}
            who={filter.who}
            onWhoChange={(who) => patchFilter({ who })}
            attentionCount={attention}
            outsideCount={outside}
            expanded={reviewingDay}
            onToggle={() => setReviewDate(reviewingDay ? null : operationalDate)}
            attentionAnchorId={attentionAnchorId}
            attentionTargetId={attentionTargetId}
          />
        )}

        <div className="min-w-0">
          {!period && exceptionsQuery.isError && (
            <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 rounded-md bg-warning-soft px-3 py-2 text-xs text-warning">
              <p className="min-w-32 flex-1">{t('attendance.review.exceptionsFailed')}</p>
              <Button variant="secondary" size="sm" onClick={() => void exceptionsQuery.refetch()}>
                {t('common.retry')}
              </Button>
            </div>
          )}
          {!period && (dayQuery.isError || reviewingDay) && (
            <AttentionQueue
              id={attentionTargetId}
              labelledBy={dayQuery.isSuccess ? attentionAnchorId : undefined}
              rows={allRows}
              exceptionRows={exceptions}
              now={now}
              operationalDate={operationalDate}
              onOpenEmployee={openEmployee}
              onReviewCase={exceptionsQuery.isSuccess ? viewEvidence : undefined}
            />
          )}
          <div className="min-w-0 pt-1">
            <AttendanceStateFilter
              counts={counts}
              resultCount={matched}
              states={filter.states}
              corrected={filter.corrected}
              onStatesChange={changeStates}
              onCorrectedChange={(corrected) => patchFilter({ corrected })}
              onClear={clearFilters}
            />
            <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs text-muted-foreground">
              <div role="status" aria-label={t('attendance.results.label')} aria-live="polite" aria-atomic="true">
                {query.isPlaceholderData ? t('attendance.results.updating') : query.isSuccess && !refused && !periodData?.limited && (
                  <>
                    <Trans
                      i18nKey="attendance.results.people"
                      count={peopleShown}
                      components={[<bdi dir="ltr" key="people" className="font-mono tabular-nums" />]}
                    />
                    {' · '}
                    <Trans
                      i18nKey="attendance.results.rows"
                      count={matched}
                      components={[<bdi dir="ltr" key="rows" className="font-mono tabular-nums" />]}
                    />
                  </>
                )}
              </div>
              {filterActive && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="min-h-[44px] rounded-sm text-primary-text underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  {t('attendance.filter.clear')}
                </button>
              )}
            </div>
            <AttendanceReviewCases.Provider value={!period && exceptionsQuery.isSuccess ? decisionIds : null}>
              <div aria-busy={query.isPlaceholderData} className={query.isPlaceholderData ? 'opacity-60' : undefined}>{body()}</div>
            </AttendanceReviewCases.Provider>
          </div>
        </div>
      </div>

      {/* Paper uses the same rows and declares both attendance and scope filters. */}
      {printable && periodData && !periodData.limited && (
        <AttendancePrintSheet
          rows={periodData.items}
          now={periodNow}
          operationalDate={periodData.period.to_date}
          period={periodData.period}
          shiftCode={shiftCode}
          search={deferredSearch}
          filter={filter}
          company={company}
          totalRows={periodData.total}
        />
      )}
      {!period && dayQuery.isSuccess && (
        <AttendancePrintSheet
          rows={filteredRows}
          decisionIds={decisionIds}
          now={now}
          operationalDate={operationalDate}
          shiftCode={shiftCode}
          search={search}
          filter={filter}
          company={company}
          totalRows={allRows.length}
        />
      )}
    </div>
  )
}
