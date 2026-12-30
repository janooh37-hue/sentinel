/**
 * AbsencesPage — the formless absence service (Services gallery tile).
 *
 * Records day-level absence rows on the employee: pick an employee, a first
 * and last day, an optional note, Save. No template, no document — the record
 * is the deliverable, and the time sheet reads it as `AB`. A superseding
 * leave covering the same days removes those rows.
 *
 * Below the form, the global absence register is searchable, selectable, and
 * supports copy, email, edit, extend-through-today, and confirmed removal
 * actions.
 *
 * Deep-link: `?employee_id=<G-id>` pre-selects the employee (same convention
 * as /application).
 */

import { ACTIVITY_STATEMENT_QUERY } from '@/pages/employees/statement/statementModel'
import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { unitLabel } from '@/lib/dutyUnits'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  Mail,
  Pencil,
  Trash2,
} from 'lucide-react'
import { toast } from '@/lib/toast'

import { api, apiErrorMessage } from '@/lib/api'
import { lostAccess, useScopedRead } from '@/pages/employees/useScopedRead'
import type { AbsenceRegisterRowRead } from '@/lib/api'
import { copyTable } from '@/lib/copyTable'
import { computeEndDate, todayIso } from '@/lib/leaveDateMath'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIsMobile } from '@/lib/useIsMobile'
import { TEMPLATES_CAP, useDraftTemplates } from '@/lib/messageTemplates'
import { useSearchParam, useUrlOverlay } from '@/lib/urlState'
import { DialogBody, DialogShell } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { ServiceArtwork } from '@/components/ui/service-artwork'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ServiceDraftTab } from '@/components/templates/ServiceDraftTab'
import {
  ABSENCE_TABLE_HEADERS,
  absenceTableCells,
  buildAbsenceTableHtml,
} from '@/pages/absences/absenceEmail'
import { AbsenceEmailDialog } from '@/pages/absences/AbsenceEmailDialog'
import { EditAbsenceDialog } from '@/pages/absences/EditAbsenceDialog'
import { LeaveEmployeePicker } from '@/pages/leaves/LeaveEmployeePicker'

function rowKey(row: AbsenceRegisterRowRead): string {
  return `${row.employee_id}|${row.start_date}|${row.end_date}`
}

export function AbsencesPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const qc = useQueryClient()
  const draftOverrides = useDraftTemplates().data?.overrides
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const isMobile = useIsMobile()
  const canEdit = has('leaves.edit')
  const canManageTemplates = has(TEMPLATES_CAP)

  const [employeeId, setEmployeeId] = useState<string | null>(
    () => searchParams.get('employee_id'),
  )
  const [mobileCreateOpen, setMobileCreateOpen] = useState<boolean>(
    () => Boolean(searchParams.get('employee_id')),
  )
  const [start, setStart] = useSearchParam('from', { fallback: todayIso() })
  const [end, setEnd] = useSearchParam('to', { fallback: todayIso() })
  const [search, setSearch] = useSearchParam('q')
  const [tab, setTab] = useSearchParam('tab', { fallback: 'records' })
  const overlay = useUrlOverlay('action', ['open'])
  const [note, setNote] = useState('')
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [deleteKey, setDeleteKey] = useState<string | null>(null)

  const dayCountFmt = useMemo(
    () =>
      new Intl.NumberFormat(i18n.language || 'en', {
        style: 'unit',
        unit: 'day',
        unitDisplay: 'short',
      }),
    [i18n.language],
  )

  // Register tables want compact dates; the weekday makes cells too wide.
  const dateFmt = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }),
    [i18n.language],
  )

  const registerQuery = useScopedRead(['absence-register'], api.listAbsenceRegister)

  const invalidateAbsences = (targetEmployeeId: string): void => {
    void qc.invalidateQueries({ queryKey: ['absence-register'] })
    void qc.invalidateQueries({
      queryKey: ['employee-absence-episodes', targetEmployeeId],
    })
    void qc.invalidateQueries({ queryKey: ['employee-absences', targetEmployeeId] })
    void qc.invalidateQueries({ queryKey: ['employee-detail', targetEmployeeId] })
    void qc.invalidateQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY] })
  }

  const writeFailed = (error: unknown): void => {
    if (lostAccess(error)) {
      setSelected(new Set())
      setDeleteKey(null)
      void registerQuery.discardAndReload()
    }
    toast.error(apiErrorMessage(error))
  }

  const createMutation = useMutation({
    mutationFn: (targetEmployeeId: string) =>
      api.createEmployeeAbsences(targetEmployeeId, {
        start_date: start,
        end_date: end,
        note: note.trim() || null,
      }),
    onSuccess: (result, targetEmployeeId) => {
      invalidateAbsences(targetEmployeeId)
      const created = result.created.length
      const skipped = result.skipped_off_roster.length
      const skippedOnLeave = result.skipped_on_leave ?? []
      if (created > 0 && skipped > 0) {
        toast.success(t('absences.savedWithSkips', { count: created, skipped }))
      } else if (created > 0) {
        toast.success(t('absences.saved', { count: created }))
      } else if (skipped > 0) {
        toast.warning(t('absences.savedWithSkips', { count: created, skipped }))
      } else {
        toast.info(t('absences.nothingToSave'))
      }
      if (skippedOnLeave.length > 0) {
        toast.warning(t('absences.skippedOnLeave', { count: skippedOnLeave.length }))
      }
      setNote('')
      setMobileCreateOpen(false)
    },
    onError: writeFailed,
  })

  const extendMutation = useMutation({
    mutationFn: (row: AbsenceRegisterRowRead) =>
      api.createEmployeeAbsences(row.employee_id, {
        start_date: computeEndDate(row.end_date, 2),
        end_date: todayIso(),
        note: null,
      }),
    onSuccess: (result, row) => {
      invalidateAbsences(row.employee_id)
      const created = result.created.length
      const skippedOffRoster = result.skipped_off_roster.length
      const skippedOnLeave = result.skipped_on_leave ?? []
      if (created > 0) {
        toast.success(t('absences.extended', { count: created }))
      }
      if (skippedOnLeave.length > 0) {
        toast.warning(t('absences.skippedOnLeave', { count: skippedOnLeave.length }))
      }
      if (skippedOffRoster > 0) {
        toast.warning(
          t('absences.savedWithSkips', {
            count: created,
            skipped: skippedOffRoster,
          }),
        )
      }
      if (created === 0 && skippedOnLeave.length === 0 && skippedOffRoster === 0) {
        toast.info(t('absences.nothingToSave'))
      }
    },
    onError: writeFailed,
  })

  const deleteMutation = useMutation({
    mutationFn: (row: AbsenceRegisterRowRead) =>
      api.deleteEmployeeAbsenceRange(row.employee_id, row.start_date, row.end_date),
    onSuccess: (_result, row) => {
      invalidateAbsences(row.employee_id)
      toast.success(t('absences.deleted'))
    },
    onError: writeFailed,
  })

  const canSubmit =
    !!employeeId && !!start && !!end && start <= end && !createMutation.isPending
  const rows = registerQuery.data?.rows ?? []
  const editKey = searchParams.get('open')
  const editing = editKey && overlay.value === 'edit' && canEdit
    ? registerQuery.snapshot?.rows.find((row) => rowKey(row) === editKey)
    : undefined
  const deleteTarget = deleteKey && canEdit
    ? registerQuery.snapshot?.rows.find((row) => rowKey(row) === deleteKey)
    : undefined
  if (deleteKey && !deleteTarget) setDeleteKey(null)
  const deleting = registerQuery.isSuccess ? deleteTarget : undefined
  const emailOpen = overlay.value === 'email'
  const canEmail = has('ledger.send') && has('ledger.view')
  const normalizedSearch = search.trim().toLowerCase()
  const filteredRows = normalizedSearch
    ? rows.filter(
        (row) =>
          row.employee_id.toLowerCase().includes(normalizedSearch) ||
          (row.employee_name_en ?? '').toLowerCase().includes(normalizedSearch) ||
          (row.employee_name_ar ?? '').toLowerCase().includes(normalizedSearch),
      )
    : rows
  const selectedRows = filteredRows.filter((row) => selected.has(rowKey(row)))
  // A transient failure keeps the last snapshot. A denial or narrower scope
  // must not reselect those episodes if a later read brings them back.
  if (selected.size && !registerQuery.snapshot) {
    setSelected(new Set())
  } else if (registerQuery.isSuccess && selectedRows.length < selected.size) {
    const remaining = rows.filter((row) => selected.has(rowKey(row)))
    if (remaining.length < selected.size) setSelected(new Set(remaining.map(rowKey)))
  }
  const emailRows = emailOpen && !registerQuery.isSuccess
    ? registerQuery.snapshot?.rows.filter((row) => selected.has(rowKey(row))) ?? []
    : selectedRows
  useEffect(() => {
    if (capabilitiesLoading) return
    if (overlay.value === 'edit' && (!canEdit || lostAccess(registerQuery.error) || (registerQuery.isSuccess && !editing))) {
      overlay.close()
    } else if (emailOpen && (!canEmail || emailRows.length === 0)) {
      overlay.close()
    }
  }, [canEdit, canEmail, capabilitiesLoading, editing, emailOpen, overlay, registerQuery.error, registerQuery.isSuccess, emailRows.length])
  const allFilteredSelected =
    filteredRows.length > 0 && filteredRows.every((row) => selected.has(rowKey(row)))
  const today = todayIso()

  const toggleAllFiltered = (checked: boolean): void => {
    setSelected((current) => {
      const next = new Set(current)
      filteredRows.forEach((row) => {
        const key = rowKey(row)
        if (checked) next.add(key)
        else next.delete(key)
      })
      return next
    })
  }

  const toggleRow = (key: string, checked: boolean): void => {
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const createFormFields = (
    <>
      <div className="flex flex-col gap-1.5">
        <Label>{t('leaves.filters.employee')}</Label>
        <LeaveEmployeePicker
          selectedId={employeeId}
          onSelect={setEmployeeId}
          placeholder={t('application.employeePicker.placeholder')}
        />
      </div>

      {employeeId && (
        <>
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="absence-start">{t('absences.form.start')}</Label>
              <input
                id="absence-start"
                type="date"
                dir="ltr"
                value={start}
                onChange={(e) => setStart(e.target.value || null)}
                className="min-h-[44px] w-full rounded-md border border-input bg-surface px-3 font-mono text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-9 sm:min-h-0 sm:text-sm"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="absence-end">{t('absences.form.end')}</Label>
              <input
                id="absence-end"
                type="date"
                dir="ltr"
                value={end}
                min={start}
                onChange={(e) => setEnd(e.target.value || null)}
                className="min-h-[44px] w-full rounded-md border border-input bg-surface px-3 font-mono text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-9 sm:min-h-0 sm:text-sm"
              />
            </div>
          </div>

          <div className="mt-4 flex flex-col gap-1.5">
            <Label htmlFor="absence-note">{t('absences.form.note')}</Label>
            <input
              id="absence-note"
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('absences.form.notePlaceholder')}
              dir="auto"
              className="min-h-[44px] w-full rounded-md border border-input bg-surface px-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-9 sm:min-h-0 sm:text-sm"
            />
          </div>

          <div className="mt-4 flex justify-end">
            <Button
              type="button"
              disabled={!canSubmit}
              onClick={() => createMutation.mutate(employeeId as string)}
              className="min-h-[44px] w-full sm:min-h-0 sm:w-auto"
            >
              {t('absences.form.save')}
            </Button>
          </div>
        </>
      )}
    </>
  )

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[1320px] flex-1 px-3 pb-10 pt-4 sm:px-6 md:px-8 md:pt-6">
        <div className="anim-fade-up">
          <header className="mb-4 md:mb-5">
            <button
              type="button"
              onClick={() => navigate('/services')}
              className="mb-2 inline-flex items-center gap-1.5 text-[0.86em] font-medium text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary pointer-coarse:min-h-[44px]"
            >
              {isAr ? (
                <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
              ) : (
                <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
              )}
              {t('application.servicesTitle')}
            </button>
            <div className="flex items-center gap-3">
              <span
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-surface text-[1.5em] leading-none ring-1 ring-hairline"
                aria-hidden
              >
                <ServiceArtwork artwork="employee-absence" size="gallery" />
              </span>
              <div className="min-w-0">
                <h2 className="truncate text-[1.4em] font-bold leading-snug tracking-tight text-foreground">
                  {t('absences.title')}
                </h2>
                <p className="mt-0.5 hidden text-[0.82em] text-muted-foreground sm:block">
                  {t('absences.subtitle')}
                </p>
              </div>
            </div>
          </header>
          <Tabs value={tab === 'email-draft' && canManageTemplates ? 'email-draft' : 'records'} onValueChange={setTab}>
            <TabsList className="mb-4 flex w-full justify-start overflow-x-auto md:mb-5">
              <TabsTrigger value="records" className="shrink-0 whitespace-nowrap">
                {t('leaves.tabs.records')}
              </TabsTrigger>
              {canManageTemplates && (
                <TabsTrigger value="email-draft" className="shrink-0 whitespace-nowrap">
                  {t('msgTemplates.tabs.emailDraft')}
                </TabsTrigger>
              )}
            </TabsList>
            {canManageTemplates && (
              <TabsContent value="email-draft" className="min-w-0">
                <ServiceDraftTab service="absences" />
              </TabsContent>
            )}
            <TabsContent value="records">

          {canEdit && !isMobile && (
          <div className="mx-auto w-full max-w-2xl">
            <div className="rounded-2xl border border-hairline bg-surface p-4 sm:p-5">
              {createFormFields}
            </div>
          </div>
          )}

          {canEdit && isMobile && (
            <div className="mb-3">
              <Button
                type="button"
                onClick={() => setMobileCreateOpen(true)}
                className="min-h-[44px] w-full gap-2"
              >
                <CalendarPlus className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                {t('absences.form.save')}
              </Button>
              <DialogShell
                open={mobileCreateOpen}
                onOpenChange={setMobileCreateOpen}
                title={t('absences.form.save')}
                description={t('absences.pickEmployee')}
                busy={createMutation.isPending}
              >
                <DialogBody>{createFormFields}</DialogBody>
              </DialogShell>
            </div>
          )}

          <section className={isMobile ? 'mt-2' : 'mt-8'} aria-label={t('absences.list.title')}>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-[0.95em] font-semibold text-foreground">
                {t('absences.list.title')}
              </h3>
              <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
                <input
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value || null)}
                  aria-label={t('absences.list.search')}
                  placeholder={t('absences.list.search')}
                  className="min-h-[44px] min-w-0 flex-1 rounded-md border border-input bg-surface px-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-9 sm:min-h-0 sm:w-64 sm:flex-none sm:text-sm"
                />
                {registerQuery.isSuccess && filteredRows.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-[44px] gap-1.5 px-3 text-[0.82em] sm:h-8 sm:min-h-0"
                    onClick={async () => {
                      try {
                        // Never export a stale selection, or silently substitute
                        // all remaining rows when the selection disappears.
                        if (!await registerQuery.confirmSnapshot()) {
                          toast.error(t('common.copyFailed'))
                          return
                        }
                        const copyRows = selectedRows.length > 0 ? selectedRows : filteredRows
                        await copyTable({
                          html: buildAbsenceTableHtml(copyRows),
                          text: [ABSENCE_TABLE_HEADERS, ...absenceTableCells(copyRows)]
                            .map((row) => row.join('\t'))
                            .join('\n'),
                        })
                        toast.success(t('absences.copied'))
                      } catch {
                        toast.error(t('common.copyFailed'))
                      }
                    }}
                  >
                    <ClipboardCopy className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                    {t('absences.copy')}
                  </Button>
                )}
                {registerQuery.isSuccess && selectedRows.length > 0 && canEmail && (
                  <Button
                    type="button"
                    variant="default"
                    className="min-h-[44px] gap-1.5 px-3 text-[0.82em] sm:h-8 sm:min-h-0"
                    onClick={() => overlay.open('email')}
                  >
                    <Mail className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                    {t('absences.email.button', { count: selectedRows.length })}
                  </Button>
                )}
              </div>
            </div>
            {registerQuery.data?.limited && (
              <p className="mb-3 text-sm text-muted-foreground">{t('absences.list.limited')}</p>
            )}
            {registerQuery.isPending ? (
              <p role="status" className="py-8 text-center text-sm text-muted-foreground">{t('common.loading')}</p>
            ) : registerQuery.isError ? (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-hairline bg-surface p-4 text-sm">
                <p>{t('common.loadError')}</p>
                <Button variant="secondary" size="sm" onClick={() => void registerQuery.refetch()}>
                  {t('common.retry')}
                </Button>
              </div>
            ) : rows.length === 0 ? (
              <div className="rounded-2xl bg-surface p-8 text-center text-[0.9em] text-muted-foreground">
                {t('absences.list.empty')}
              </div>
            ) : filteredRows.length === 0 ? (
              <div className="rounded-2xl bg-surface p-8 text-center text-[0.9em] text-muted-foreground">
                {t('absences.list.noMatch')}
              </div>
            ) : isMobile ? (
              <div className="space-y-2.5" data-testid="absences-mobile-list">
                <label className="flex min-h-[44px] items-center gap-2.5 rounded-xl border border-hairline bg-surface px-3.5 py-2 text-xs font-semibold text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={allFilteredSelected}
                    onChange={(event) => toggleAllFiltered(event.target.checked)}
                    aria-label={t('absences.list.selectAll')}
                    className="h-4 w-4 accent-primary"
                  />
                  <span>{t('absences.list.selectAll')}</span>
                  <span className="ms-auto font-mono tabular-nums">
                    {selectedRows.length > 0 ? `${selectedRows.length}/${filteredRows.length}` : filteredRows.length}
                  </span>
                </label>

                {filteredRows.map((row) => {
                  const key = rowKey(row)
                  const displayName = isAr
                    ? (row.employee_name_ar ?? row.employee_name_en ?? '')
                    : (row.employee_name_en ?? '')
                  const isSelected = selected.has(key)
                  const upToDate = row.end_date >= today
                  const displayStart = dateFmt.format(new Date(`${row.start_date}T00:00:00`))
                  const displayEnd = dateFmt.format(new Date(`${row.end_date}T00:00:00`))
                  return (
                    <article
                      key={key}
                      className={`rounded-2xl border p-3.5 transition-colors ${
                        isSelected
                          ? 'border-primary/40 bg-primary-soft/60'
                          : 'border-hairline bg-surface'
                      }`}
                    >
                      <div className="flex items-start gap-2">
                        <label className="-ms-2 -mt-1 flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={(event) => toggleRow(key, event.target.checked)}
                            aria-label={t('absences.list.selectRow', {
                              name: displayName,
                              id: row.employee_id,
                              start: displayStart,
                              end: displayEnd,
                            })}
                            className="h-4 w-4 accent-primary"
                          />
                        </label>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="truncate text-sm font-semibold text-foreground" dir="auto">
                                {displayName}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                                <bdi dir="ltr" className="font-mono">{row.employee_id}</bdi>
                                {row.duty_unit && (
                                  <>
                                    <span aria-hidden className="text-faint">·</span>
                                    <span className="truncate" dir="auto">{unitLabel(row.duty_unit, t)}</span>
                                  </>
                                )}
                              </div>
                            </div>
                            <span className="shrink-0 rounded-full bg-accent-soft px-2.5 py-0.5 font-mono text-xs font-bold text-accent tabular-nums">
                              {dayCountFmt.format(row.days)}
                            </span>
                          </div>

                          <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                            <span className="inline-flex items-center gap-1 rounded-lg bg-surface-tinted px-2 py-1 font-mono text-foreground">
                              <bdi dir="ltr">{displayStart}</bdi>
                              <span aria-hidden className="inline-block text-faint rtl:rotate-180">→</span>
                              <bdi dir="ltr">{displayEnd}</bdi>
                            </span>
                            {upToDate && (
                              <span className="rounded-full bg-warning-soft px-2 py-0.5 text-[0.88em] font-semibold text-warning">
                                {t('absences.email.caseAbsent')}
                              </span>
                            )}
                          </div>

                          {row.notes && (
                            <p className="mt-2 break-words text-xs text-muted-foreground" dir="auto">
                              {row.notes}
                            </p>
                          )}
                        </div>
                      </div>

                      {canEdit && (
                        <div className="mt-3 flex items-center justify-end gap-1.5 border-t border-hairline pt-2.5">
                          <button
                            type="button"
                            onClick={() => overlay.open('edit', { open: rowKey(row) })}
                            aria-label={t('absences.actions.edit')}
                            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-border bg-surface-raised px-3 text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <Pencil className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                          </button>
                          <button
                            type="button"
                            onClick={() => extendMutation.mutate(row)}
                            disabled={upToDate || extendMutation.isPending}
                            title={
                              upToDate
                                ? t('absences.actions.stillAbsentUpToDate')
                                : undefined
                            }
                            aria-label={t('absences.actions.stillAbsent')}
                            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-border bg-surface-raised px-3 text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <CalendarPlus className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteKey(rowKey(row))}
                            aria-label={t('common.delete')}
                            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-border bg-surface-raised px-3 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <Trash2 className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                          </button>
                        </div>
                      )}
                    </article>
                  )
                })}
              </div>
            ) : (
              <div className="overflow-x-auto rounded-2xl border border-hairline bg-surface">
                <table className="w-full min-w-[880px] border-collapse text-[0.86em]">
                  <thead>
                    <tr className="border-b border-hairline bg-primary text-primary-foreground">
                      <th className="px-3 py-2 text-start font-semibold">
                        <input
                          type="checkbox"
                          checked={allFilteredSelected}
                          onChange={(event) => toggleAllFiltered(event.target.checked)}
                          aria-label={t('absences.list.selectAll')}
                          className="h-4 w-4 accent-primary"
                        />
                      </th>
                      <th className="px-3 py-2 text-start font-semibold">#</th>
                      <th className="px-3 py-2 text-start font-semibold">
                        {t('absences.table.id')}
                      </th>
                      <th className="px-3 py-2 text-start font-semibold">
                        {t('absences.table.name')}
                      </th>
                      <th className="px-3 py-2 text-start font-semibold">
                        {t('absences.table.unit')}
                      </th>
                      <th className="px-3 py-2 text-start font-semibold">
                        {t('absences.table.start')}
                      </th>
                      <th className="px-3 py-2 text-start font-semibold">
                        {t('absences.table.end')}
                      </th>
                      <th className="px-3 py-2 text-start font-semibold">
                        {t('absences.table.totalDays')}
                      </th>
                      <th className="px-3 py-2 text-start font-semibold">
                        {t('absences.table.notes')}
                      </th>
                      {canEdit && (
                        <th className="px-3 py-2" aria-label={t('common.actions')} />
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.map((row, index) => {
                      const key = rowKey(row)
                      const displayName = isAr
                        ? (row.employee_name_ar ?? row.employee_name_en ?? '')
                        : (row.employee_name_en ?? '')
                      const isSelected = selected.has(key)
                      const upToDate = row.end_date >= today
                      const displayStart = dateFmt.format(
                        new Date(`${row.start_date}T00:00:00`),
                      )
                      const displayEnd = dateFmt.format(new Date(`${row.end_date}T00:00:00`))
                      return (
                        <tr
                          key={key}
                          className={`border-b border-hairline last:border-b-0 ${
                            isSelected ? 'bg-primary-soft' : ''
                          }`}
                        >
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={(event) => toggleRow(key, event.target.checked)}
                              aria-label={t('absences.list.selectRow', {
                                name: displayName,
                                id: row.employee_id,
                                start: displayStart,
                                end: displayEnd,
                              })}
                              className="h-4 w-4 accent-primary"
                            />
                          </td>
                          <td className="px-3 py-2 text-muted-foreground">{index + 1}</td>
                          <td className="px-3 py-2 font-mono">{row.employee_id}</td>
                          <td className="px-3 py-2" dir="auto">
                            {displayName}
                          </td>
                          <td className="px-3 py-2" dir="auto">
                            {unitLabel(row.duty_unit, t)}
                          </td>
                          <td className="px-3 py-2 font-mono">{displayStart}</td>
                          <td className="px-3 py-2 font-mono">{displayEnd}</td>
                          <td className="px-3 py-2 font-mono">{row.days}</td>
                          <td
                            className="max-w-[240px] truncate px-3 py-2 text-muted-foreground"
                            dir="auto"
                          >
                            {row.notes ?? ''}
                          </td>
                          {canEdit && (
                            <td className="px-3 py-2 text-end">
                              <div className="inline-flex items-center justify-end gap-1">
                                <button
                                  type="button"
                                  onClick={() => overlay.open('edit', { open: rowKey(row) })}
                                  aria-label={t('absences.actions.edit')}
                                  className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  <Pencil
                                    className="h-4 w-4"
                                    strokeWidth={1.8}
                                    aria-hidden
                                  />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => extendMutation.mutate(row)}
                                  disabled={upToDate || extendMutation.isPending}
                                  title={
                                    upToDate
                                      ? t('absences.actions.stillAbsentUpToDate')
                                      : undefined
                                  }
                                  aria-label={t('absences.actions.stillAbsent')}
                                  className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  <CalendarPlus
                                    className="h-4 w-4"
                                    strokeWidth={1.8}
                                    aria-hidden
                                  />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDeleteKey(rowKey(row))}
                                  aria-label={t('common.delete')}
                                  className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  <Trash2
                                    className="h-4 w-4"
                                    strokeWidth={1.8}
                                    aria-hidden
                                  />
                                </button>
                              </div>
                            </td>
                          )}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
            </TabsContent>
          </Tabs>
        </div>
      </div>

      {editing && (
        <EditAbsenceDialog
          key={rowKey(editing)}
          open={registerQuery.isSuccess}
          row={editing}
          onOpenChange={(open) => {
            if (!open) overlay.close()
          }}
          onSaved={invalidateAbsences}
          onError={writeFailed}
        />
      )}
      {canEmail && emailOpen && emailRows.length > 0 && (
        <AbsenceEmailDialog
          open={registerQuery.isSuccess}
          rows={emailRows}
          draftOverrides={draftOverrides}
          confirmAccess={registerQuery.confirmSnapshot}
          onOpenChange={(open) => {
            if (!open) overlay.close()
          }}
        />
      )}

      <ConfirmDialog
        open={canEdit && !!deleting}
        onOpenChange={(open) => {
          if (!open) setDeleteKey(null)
        }}
        title={t('absences.list.confirmDeleteRange', {
          start: deleting ? dateFmt.format(new Date(`${deleting.start_date}T00:00:00`)) : '',
          end: deleting ? dateFmt.format(new Date(`${deleting.end_date}T00:00:00`)) : '',
          count: deleting?.days ?? 0,
        })}
        confirmLabel={t('common.delete')}
        destructive
        onConfirm={() => {
          if (deleting) deleteMutation.mutate(deleting)
        }}
      />
    </div>
  )
}
