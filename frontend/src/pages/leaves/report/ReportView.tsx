/**
 * ReportView — the Records page's printable leave report: an options panel at
 * the inline start and the paper beside it, exactly as it prints, under one
 * row of actions (Print / Save PDF / Send). «Save PDF» saves that same sheet,
 * printed to a file by the server's browser (no print dialog).
 *
 * It opens with the register's filters (`seed`) and keeps its own choices
 * after that, so shaping a report never disturbs the register. Rows come from
 * the register's already-fetched list; nothing is refetched. `paperOnly`
 * renders just the paper, hidden on screen: the register's Ctrl+P path.
 *
 * Rejected and cancelled leaves are not days taken, so they count only when
 * the operator picks those statuses explicitly.
 */
import { lazy, Suspense, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import { FileDown, Loader2, Paperclip, PenLine, Printer } from 'lucide-react'
import { toast } from '@/lib/toast'

import { api, apiErrorMessage, type LeaveListItem } from '@/lib/api'
import { isQuickActionAllowed } from '@/lib/dashboardLayout'
import { UNASSIGNED, unitOptions } from '@/lib/dutyUnits'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { useCapabilities } from '@/lib/useCapabilities'
import { emptyAttachmentsState, toGenerateSpecs } from '@/components/application/attachmentsState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { cn } from '@/lib/utils'

import { LeaveEmployeePicker } from '../LeaveEmployeePicker'
import { canonStatus } from '../lifecycle'
import { leaveEmployeeName } from '../leaveEmployeeName'
import {
  CHIP_BASE, CHIP_OFF, CHIP_ON, FIELD_LABEL, SEGMENT_BUTTON, SEGMENT_GROUP,
  SEGMENT_OFF, SEGMENT_ON, WORKFLOW_STATUSES, toggleItem,
} from './controls'
import { dateLocale, fmtDayMonthYear, fmtMonthYear } from './fmt'
import { CANONICAL_KINDS, type KindId } from './kinds'
import {
  applyScope, buildReportSections, isDeparted, isPermit, matchesCompany, matchesStaff, periodLeaves, periodWindow,
  type MonthRef, type ReportPeriod, type ReportSort, type StaffFilter,
} from './reportData'
import { filedSubject, kindLabel, permitLabel, reportBodyHtml, type FiledScope } from './reportDocument'
import { SendReportDialog } from './SendReportDialog'
import { EmployeeReportDetails } from './EmployeeReportDetails'
import { ReportPaper } from './ReportPaper'

const DocPdfCanvas = lazy(() => import('@/pages/application/DocPdfCanvas'))
const AttachmentsBlock = lazy(() => import('@/components/application/AttachmentsBlock').then(
  ({ AttachmentsBlock: Block }) => ({ default: Block }),
))

/** The register's filters at the moment the report opens. */
export interface ReportSeed {
  kinds: KindId[]
  statuses: string[]
  employeeId: string | null
  month: MonthRef | null
}

const PERIOD_MODES: ReportPeriod['mode'][] = ['month', 'range', 'year']
const STAFF_OPTIONS: StaffFilter[] = ['all', 'ours', 'loaned']
/** Sort choices, labelled with the paper's own column headings. */
const SORT_LABEL_KEYS: Record<ReportSort['key'], string> = {
  days: 'leaves.report.colTotalDays',
  name: 'leaves.report.colName',
  id: 'leaves.report.colId',
  unit: 'leaves.report.colUnit',
}
const NOT_TAKEN = ['Rejected', 'Cancelled']

interface ReportViewProps {
  all: LeaveListItem[]
  today: string
  seed: ReportSeed
  paperOnly?: boolean
}

export function ReportView({ all, today, seed, paperOnly = false }: ReportViewProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const ids = useId()
  const [params, setParams] = useSearchParams()
  const prototype = import.meta.env.VITE_LEAVE_REPORT_PROTOTYPE === '1'
  const bold = prototype && params.get('variant') === 'B'
  function changeDesign(variant: 'A' | 'B') {
    const next = new URLSearchParams(params)
    next.set('variant', variant)
    setParams(next, { replace: true })
  }

  const [periodMode, setPeriodMode] = useState<ReportPeriod['mode']>(seed.month ? 'month' : 'year')
  const [month, setMonth] = useState(
    seed.month
      ? `${seed.month.year}-${String(seed.month.monthIndex + 1).padStart(2, '0')}`
      : today.slice(0, 7),
  )
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [year, setYear] = useState(seed.month?.year ?? Number(today.slice(0, 4)))
  const [kinds, setKinds] = useState(seed.kinds)
  const [statuses, setStatuses] = useState(seed.statuses)
  const [employeeId, setEmployeeId] = useState(seed.employeeId)
  const [staff, setStaff] = useState<StaffFilter>('all')
  const [company, setCompany] = useState<string | null>(null)
  const [excludeDeparted, setExcludeDeparted] = useState(true)
  const [sort, setSort] = useState<ReportSort>({ key: 'days', dir: 'desc' })
  const [withSignatures, setWithSignatures] = useState(false)
  const [selected, setSelected] = useState(() => new Set<number>())
  const [extras, setExtras] = useState(emptyAttachmentsState)
  const [uploading, setUploading] = useState(false)
  const [showFiles, setShowFiles] = useState(false)
  const [printJob, setPrintJob] = useState<{ blob: Blob; key: string } | null>(null)
  const printed = useRef(false)

  const { period, picked, sections } = useMemo(() => {
    const period: ReportPeriod =
      periodMode === 'year'
        ? { mode: 'year', year }
        : periodMode === 'month'
          ? { mode: 'month', month }
          : { mode: 'range', from, to }
    const picked = applyScope(all, { month: null, employeeId, kinds, statuses, q: '' }).filter(
      (r) =>
        matchesStaff(r, staff) &&
        matchesCompany(r, company) &&
        !(excludeDeparted && isDeparted(r)) &&
        (statuses.length > 0 || !NOT_TAKEN.includes(canonStatus(r.status))),
    )
    const sections = buildReportSections(picked, period, sort, (r) => leaveEmployeeName(r, i18n.language), i18n.language, bold)
    return { period, picked, sections }
  }, [all, periodMode, year, month, from, to, employeeId, kinds, statuses, staff, company, excludeDeparted, sort, i18n.language, bold])

  const companies = useMemo(() => unitOptions(all.map((r) => ({ duty_unit: r.employee_duty_unit }))), [all])

  const years = useMemo(
    () =>
      [...new Set([Number(today.slice(0, 4)), ...all.map((r) => Number(r.start_date.slice(0, 4)))])].sort(
        (a, b) => b - a,
      ),
    [all, today],
  )

  const employeeRow = employeeId ? all.find((r) => r.employee_id === employeeId) : undefined
  // The report's scope in the UI language, for the paper.
  const describe = (tt: TFunction, lang: string) => {
    const loc = dateLocale(lang)
    const range = tt('leaves.report.rangeLabel', {
      from: from ? fmtDayMonthYear(from, loc) : '…',
      to: to ? fmtDayMonthYear(to, loc) : '…',
    })
    // Each sheet names its own month; the facts carry the wider period only
    // when it spans more than one month.
    const periodLabel = periodMode === 'year' ? String(year) : periodMode === 'range' && (from || to) ? range : null
    const employeeName = employeeRow ? leaveEmployeeName(employeeRow, lang) : employeeId
    const companyName = company === UNASSIGNED ? tt('dutyLocations.unassigned') : company
    return {
      periodLabel,
      // The saved PDF's name: period, then company or employee when scoped.
      fileScope: [periodMode === 'month' ? month && fmtMonthYear(month, loc) : periodLabel, companyName, employeeName]
        .filter(Boolean)
        .join(' — '),
      facts: [
        periodLabel,
        staff !== 'all' && tt(`leaves.report.staff.${staff}`),
        companyName,
        excludeDeparted && tt('leaves.report.departedExcluded'),
        statuses.map((s) => tt(`leaves.status.${s}`)).join(', '),
        employeeName,
      ].filter((f): f is string => !!f),
      title: tt('leaves.report.paperTitle', {
        topic:
          kinds.length > 0
            ? kinds.map((k) => kindLabel(tt, lang, k)).join(', ')
            : tt('leaves.report.allKinds'),
      }),
    }
  }
  const { periodLabel, facts, title, fileScope } = describe(t, i18n.language)
  // The filed General Book is always Arabic, like the book itself.
  const arT = i18n.getFixedT('ar')
  const filedScope: FiledScope = {
    period,
    company: company === UNASSIGNED ? arT('dutyLocations.unassigned') : company || undefined,
    employee: employeeId
      ? { id: employeeId, name: employeeRow ? leaveEmployeeName(employeeRow, 'ar') : employeeId }
      : undefined,
    limits: [
      ...kinds.map((k) => kindLabel(arT, 'ar', k)),
      ...(staff !== 'all' ? [arT(`leaves.report.staff.${staff}`)] : []),
      ...statuses.map((s) => arT(`leaves.status.${s}`)),
    ],
  }

  const { has } = useCapabilities()
  const canSend =
    isQuickActionAllowed('General Book', has) &&
    has('books.category.6/1') &&
    has('books.submit') &&
    has('books.edit')
  const [sending, setSending] = useState(false)
  const canAdd = has('documents.generate') && has('books.view')
  const papers = useMemo(() => periodLeaves(picked, periodWindow(period))
    .filter((row) => employeeId || row.days > 0 || isPermit(row))
    .flatMap((row) => (row.report_papers ?? []).filter((p) => p.has_pdf).map((p) => ({
      id: p.document_id, ref: p.ref, row,
    }))), [picked, period, employeeId])
  const documentIds = papers.filter(({ id }) => selected.has(id)).map(({ id }) => id)
  const attachments = canAdd ? toGenerateSpecs(extras) : []
  const fileCount = documentIds.length + attachments.length
  const fileLabel = t('leaves.report.fileCount', { count: fileCount })
  const allSelected = papers.length > 0 && documentIds.length === papers.length
  const { data: emp } = useQuery({
    queryKey: ['employee', employeeId],
    queryFn: () => api.getEmployee(employeeId ?? ''),
    enabled: !!employeeId,
  })
  const buildBody = (): string =>
    reportBodyHtml({
      t: arT,
      lang: 'ar',
      locale: dateLocale('ar'),
      scope: filedScope,
      sections,
      bold,
      rows: picked,
      window: periodWindow(period),
      employee: employeeId ? { emp, all, today } : undefined,
    })
  // «Save PDF» posts the very sheet «Print» prints; the server's own browser
  // prints it, so the file matches the print without a print dialog.
  const sheetRef = useRef<HTMLDivElement>(null)
  const savePdf = useMutation({
    onMutate: (print: boolean) => toast.loading(t(print ? 'leaves.report.preparingPrint' : 'leaves.report.savingPdf')),
    mutationFn: () =>
      api.leaveReportPdf({
        html: sheetRef.current?.querySelector('.print-leave-report')?.outerHTML ?? '',
        lang: i18n.language.startsWith('ar') ? 'ar' : 'en',
        document_ids: documentIds,
        attachments,
      }),
    onSuccess: (blob, print, toastId) => {
      if (print) {
        toast.dismiss(toastId)
        printed.current = false
        setPrintJob({ blob, key: crypto.randomUUID() })
        return
      }
      // Characters Windows rejects and bidi controls (a pasted RLE/LRM reorders
      // the whole name in the download bar) become spaces.
      const filename = `${t('leaves.report.pdfFilename', { scope: fileScope, date: today })
        // eslint-disable-next-line no-control-regex
        .replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/(?:\s*—\s*){2,}/g, ' — ') // an empty scope leaves one separator, not two
        .trim()}.pdf`
      saveOrShareBlob(blob, filename)
      toast.success(t('leaves.report.pdfSaved'), { id: toastId })
    },
    onError: (err, _vars, toastId) => toast.error(apiErrorMessage(err), { id: toastId }),
  })

  const disabled = (!sections.length && !employeeId) || uploading || savePdf.isPending
  const printShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!fileCount || event.defaultPrevented || event.key.toLowerCase() !== 'p' ||
        event.altKey || event.shiftKey || event.ctrlKey === event.metaKey) return
    event.preventDefault()
    if (!disabled && !sending && !printJob) savePdf.mutate(true)
  })
  useEffect(() => {
    if (paperOnly) return
    const keydown = (event: KeyboardEvent) => printShortcut(event)
    const done = () => setPrintJob(null)
    window.addEventListener('keydown', keydown)
    window.addEventListener('afterprint', done)
    return () => {
      window.removeEventListener('keydown', keydown)
      window.removeEventListener('afterprint', done)
    }
  }, [paperOnly])

  const paper = (
    <ReportPaper
      sections={sections}
      bold={bold}
      title={title}
      facts={facts}
      emptyHeading={periodLabel ?? title}
      today={today}
      signatures={withSignatures}
      lead={
        employeeId
          ? {
              // The name is already in the facts line and the card; a long
              // name as the sheet heading would crush the letterhead.
              heading: t('leaves.report.empDetails'),
              body: (
                <EmployeeReportDetails
                  employeeId={employeeId}
                  all={all}
                  rows={picked}
                  window={periodWindow(period)}
                  today={today}
                />
              ),
            }
          : undefined
      }
      onScreen={!paperOnly}
    />
  )
  if (paperOnly) return paper

  return (
    <div className="grid grid-cols-[19rem_minmax(0,1fr)] items-start gap-6 max-lg:grid-cols-[minmax(0,1fr)] print:block">
      {/* Sticky in the tab's scroll box; 21rem ≈ shell + page header + view toolbar + bottom padding, so the
          panel's own scrollbar keeps every option reachable at any scroll position of the paper. */}
      <section
        aria-label={t('leaves.report.optionsLabel')}
        className="flex flex-col gap-5 rounded-2xl border border-hairline bg-surface p-4 lg:sticky lg:top-0 lg:max-h-[calc(100dvh-21rem)] lg:overflow-y-auto"
        data-print-hide
      >
        <fieldset className="min-w-0">
          <legend className={FIELD_LABEL}>{t('leaves.report.optPeriod')}</legend>
          <div className={cn(SEGMENT_GROUP, 'mb-2')}>
            {PERIOD_MODES.map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={periodMode === m}
                onClick={() => setPeriodMode(m)}
                className={cn(SEGMENT_BUTTON, 'flex-1 justify-center whitespace-nowrap px-2', periodMode === m ? SEGMENT_ON : SEGMENT_OFF)}
              >
                {t(`leaves.report.period_${m}`)}
              </button>
            ))}
          </div>
          {periodMode === 'month' && (
            <Input
              type="month"
              aria-label={t('leaves.report.period_month')}
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              className="h-9 font-mono tabular-nums"
            />
          )}
          {periodMode === 'range' && (
            // The bounds cap each other, so a range can't be inverted into a
            // silently empty report.
            <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-2 text-[0.8em] text-muted-foreground">
              <span>{t('leaves.report.rangeFrom')}</span>
              <Input
                type="date"
                aria-label={t('leaves.report.rangeFrom')}
                value={from}
                max={to || undefined}
                onChange={(e) => setFrom(e.target.value)}
                className="h-9 font-mono tabular-nums"
              />
              <span>{t('leaves.report.rangeTo')}</span>
              <Input
                type="date"
                aria-label={t('leaves.report.rangeToLabel')}
                value={to}
                min={from || undefined}
                onChange={(e) => setTo(e.target.value)}
                className="h-9 font-mono tabular-nums"
              />
            </div>
          )}
          {periodMode === 'year' && (
            <select
              aria-label={t('leaves.report.period_year')}
              value={year}
              onChange={(e) => setYear(Number(e.target.value))}
              className={cn(NATIVE_SELECT, 'w-full')}
            >
              {years.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          )}
        </fieldset>

        <fieldset className="min-w-0">
          <legend className={FIELD_LABEL}>{t('leaves.report.colKind')}</legend>
          <div className="flex flex-wrap gap-1.5">
            {CANONICAL_KINDS.map((k) => {
              const active = kinds.includes(k.id)
              return (
                <button
                  key={k.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setKinds(toggleItem(kinds, k.id))}
                  className={cn(CHIP_BASE, 'gap-1', active ? CHIP_ON : CHIP_OFF)}
                >
                  <span aria-hidden="true">{k.emoji}</span>
                  {kindLabel(t, i18n.language, k.id)}
                </button>
              )
            })}
          </div>
        </fieldset>

        <fieldset className="min-w-0">
          <legend className={FIELD_LABEL}>{t('leaves.report.optStaff')}</legend>
          <div className={SEGMENT_GROUP}>
            {STAFF_OPTIONS.map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={staff === s}
                onClick={() => setStaff(s)}
                className={cn(SEGMENT_BUTTON, 'flex-1 justify-center whitespace-nowrap px-2', staff === s ? SEGMENT_ON : SEGMENT_OFF)}
              >
                {t(`leaves.report.staff.${s}`)}
              </button>
            ))}
          </div>
          <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-[0.85em] text-foreground">
            <input
              type="checkbox"
              checked={excludeDeparted}
              onChange={(e) => setExcludeDeparted(e.target.checked)}
              className="h-4 w-4 accent-primary"
            />
            {t('leaves.report.excludeDeparted')}
          </label>
        </fieldset>

        <div className="min-w-0">
          <label htmlFor={`${ids}-company`} className={FIELD_LABEL}>
            {t('leaves.report.optCompany')}
          </label>
          <select
            id={`${ids}-company`}
            value={company ?? ''}
            onChange={(e) => setCompany(e.target.value || null)}
            className={cn(NATIVE_SELECT, 'w-full')}
          >
            <option value="">{t('leaves.report.allCompanies')}</option>
            {[...companies, UNASSIGNED].map((c) => (
              <option key={c} value={c}>
                {c === UNASSIGNED ? t('dutyLocations.unassigned') : c}
              </option>
            ))}
          </select>
        </div>

        <fieldset className="min-w-0">
          <legend className={FIELD_LABEL}>{t('leaves.columns.status')}</legend>
          <div className="flex flex-wrap gap-1.5">
            {WORKFLOW_STATUSES.map((s) => {
              const active = statuses.includes(s)
              return (
                <button
                  key={s}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setStatuses(toggleItem(statuses, s))}
                  className={cn(CHIP_BASE, active ? CHIP_ON : CHIP_OFF)}
                >
                  {t(`leaves.status.${s}`)}
                </button>
              )
            })}
          </div>
        </fieldset>

        <div className="min-w-0">
          <span className={FIELD_LABEL}>{t('leaves.columns.employee')}</span>
          <LeaveEmployeePicker selectedId={employeeId} onSelect={setEmployeeId} />
        </div>

        <div>
          <label htmlFor={`${ids}-sort`} className={FIELD_LABEL}>
            {t('leaves.report.optSort')}
          </label>
          <div className="flex gap-2">
            <select
              id={`${ids}-sort`}
              value={sort.key}
              onChange={(e) => setSort({ ...sort, key: e.target.value as ReportSort['key'] })}
              className={cn(NATIVE_SELECT, 'min-w-0 flex-1')}
            >
              {(Object.keys(SORT_LABEL_KEYS) as ReportSort['key'][]).map((k) => (
                <option key={k} value={k}>
                  {t(SORT_LABEL_KEYS[k])}
                </option>
              ))}
            </select>
            <select
              aria-label={t('leaves.report.optSortDir')}
              value={sort.dir}
              onChange={(e) => setSort({ ...sort, dir: e.target.value as ReportSort['dir'] })}
              className={NATIVE_SELECT}
            >
              <option value="desc">{t('leaves.report.sortDesc')}</option>
              <option value="asc">{t('leaves.report.sortAsc')}</option>
            </select>
          </div>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-2 text-[0.85em] text-foreground">
          <input
            type="checkbox"
            checked={withSignatures}
            onChange={(e) => setWithSignatures(e.target.checked)}
            className="h-4 w-4 accent-primary"
          />
          {t('leaves.report.includeSignatures')}
        </label>
        <SendReportDialog
          open={sending}
          onOpenChange={setSending}
          subject={filedSubject(arT, dateLocale('ar'), filedScope)}
          scope={fileCount ? [...facts, fileLabel] : facts}
          buildBody={buildBody}
          documentIds={documentIds}
          attachments={attachments}
          onSent={() => {
            setSelected(new Set())
            setExtras(emptyAttachmentsState())
          }}
        />
      </section>

      <div ref={sheetRef} className="flex min-w-0 flex-col gap-4 print:block">
        {prototype && !printJob && (
          <div data-print-hide className="mx-auto flex w-full max-w-[210mm] items-center gap-2 print:hidden">
            <span className="me-auto text-sm font-medium">{i18n.dir() === 'rtl' ? 'تصميم التقرير' : 'Report design'}</span>
            <div className="flex rounded-xl border border-hairline bg-surface p-1"
              onKeyDown={(event) => {
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                  event.preventDefault()
                  event.currentTarget.querySelector<HTMLButtonElement>('button[aria-pressed=false]')?.focus()
                  changeDesign(bold ? 'A' : 'B')
                }
              }}>
              {(['A', 'B'] as const).map((variant) => (
                <button key={variant} type="button" aria-pressed={bold === (variant === 'B')}
                  className="min-h-11 cursor-pointer rounded-lg px-3 text-sm font-medium aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                  onClick={() => changeDesign(variant)}>
                  <bdi dir="ltr">{variant}</bdi>{' · '}{i18n.dir() === 'rtl'
                    ? variant === 'A' ? 'الأصلي' : 'الجريء'
                    : variant === 'A' ? 'Original' : 'Bold'}
                </button>
              ))}
            </div>
          </div>
        )}
        {/* Same width as the sheet, so the row starts at the paper's edge. */}
        <div className="mx-auto flex w-full max-w-[210mm] flex-wrap items-center gap-2 print:hidden" data-print-hide>
          <Button type="button" disabled={disabled || !!printJob} onClick={() => fileCount ? savePdf.mutate(true) : window.print()}>
            <Printer className="h-4 w-4" aria-hidden />
            {t('leaves.report.print')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={disabled || !!printJob}
            aria-busy={savePdf.isPending || undefined}
            onClick={() => savePdf.mutate(false)}
          >
            {savePdf.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <FileDown className="h-4 w-4" aria-hidden />
            )}
            {t('leaves.report.savePdf')}
          </Button>
          {canSend && (
            <Button
              type="button"
              variant="secondary"
              disabled={disabled || !!printJob}
              onClick={() => setSending(true)}
            >
              <PenLine className="h-4 w-4" aria-hidden />
              {t('leaves.report.sendTitle')}
            </Button>
          )}
        </div>
        {printJob ? (
          <>
            <Button type="button" variant="secondary" className="self-start" data-print-hide onClick={() => setPrintJob(null)}>
              {t('leaves.report.view_report')}
            </Button>
            <div className="print-paper mx-auto w-full max-w-[210mm]">
              <Suspense fallback={<p role="status">{t('leaves.report.preparingPrint')}</p>}>
                <DocPdfCanvas bare eager pdfBlob={printJob.blob} sourceKey={printJob.key} onReady={() => {
                  if (printed.current) return
                  printed.current = true
                  window.print()
                }} />
              </Suspense>
            </div>
          </>
        ) : (
          <div className="mx-auto w-full max-w-[210mm]">
            {(papers.length > 0 || canAdd) && (
              <div data-print-hide className="mb-4 rounded-xl border border-hairline bg-surface px-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-x-3">
                  {papers.length > 0 && (
                    <label className="flex min-h-11 cursor-pointer items-center gap-2">
                      <input type="checkbox" className="size-4 accent-primary" checked={allSelected}
                        ref={(el) => { if (el) el.indeterminate = !allSelected && documentIds.length > 0 }}
                        onChange={() => setSelected(new Set(allSelected ? [] : papers.map((p) => p.id)))} />
                      {t('leaves.report.attachForms', { count: papers.length })}
                    </label>
                  )}
                  <button type="button" aria-expanded={showFiles} onClick={() => setShowFiles(!showFiles)}
                    className="inline-flex min-h-11 items-center gap-2 rounded-md font-medium text-primary hover:underline">
                    <Paperclip className="size-4" aria-hidden />
                    {fileCount ? fileLabel : t('leaves.report.chooseFiles')}
                  </button>
                </div>
                {(showFiles || uploading) && (
                  <div className="border-t border-hairline pb-3">
                    <div className="max-h-56 overflow-y-auto">
                      {papers.map(({ id, ref, row }) => (
                        <label key={id} className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-2 py-1">
                          <input type="checkbox" className="size-4 accent-primary" checked={selected.has(id)}
                            onChange={() => {
                              const next = new Set(selected)
                              if (next.has(id)) next.delete(id)
                              else next.add(id)
                              setSelected(next)
                            }} />
                          <span className="min-w-0 flex-1 py-1">
                            <bdi>{leaveEmployeeName(row, i18n.language)}</bdi>
                            <span className="block text-xs text-muted-foreground">
                              {permitLabel(t, i18n.language, row)}
                            </span>
                          </span>
                          <bdi dir="ltr" className="text-xs text-muted-foreground">{ref}</bdi>
                        </label>
                      ))}
                    </div>
                    {canAdd && (
                      <Suspense fallback={<p role="status">{t('common.loading')}</p>}>
                        <AttachmentsBlock slots={[]} state={extras} onChange={setExtras} onBusyChange={setUploading} />
                      </Suspense>
                    )}
                  </div>
                )}
              </div>
            )}
            <div className="overflow-x-auto p-px print:overflow-visible print:p-0">
              <div className="min-w-[650px] print:min-w-0">{paper}</div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
