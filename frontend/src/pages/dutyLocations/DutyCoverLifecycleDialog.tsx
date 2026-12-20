import { useId, useMemo, useState, type RefObject } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { FormProvider, useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useAuth } from '@/lib/authContext'
import { ltr } from '@/lib/bidi'
import { dutyCoverApi, dutyCoverErrorMessage, type DutyCover, type DutyCoverLetter } from '@/lib/dutyCover'
import { pickEmployeeName } from '@/lib/employeeName'
import { parseUtcMs } from '@/lib/time'
import { toast } from '@/lib/toast'
import { normalizeDigits } from '@/lib/utils'
import { DutyCoverLetterFields } from './DutyCoverLetterFields'
import { coverBoundary, DUBAI_OFFSET, dubaiInputParts } from './dutyCoverDates'
import { manageDateFormatters } from './dutyCoverList'
import { refreshAfterDutyCoverChange, refreshDutyCoverRows } from './dutyCoverQueries'
import { coverLetterDefaultsKey, loadTransferDefaults, saveTransferDefaults } from './transferDefaults'

export type DutyCoverAction = 'extend' | 'return' | 'cancel' | 'letter'

interface ActionProps {
  cover: DutyCover
  retryCover?: () => void
  returnFocusRef: RefObject<HTMLElement | null>
  fallbackFocusRef?: RefObject<HTMLElement | null>
  onClose: () => void
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TIME_24H_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const TIME_EXAMPLE = '17:00'

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false
  const parsed = Date.parse(`${value}T00:00:00Z`)
  if (!Number.isFinite(parsed)) return false
  return new Date(parsed).toISOString().slice(0, 10) === value
}

function normalizeTime24Input(raw: string): string {
  const western = normalizeDigits(raw)
  if (/^\d{4}$/.test(western)) return `${western.slice(0, 2)}:${western.slice(2)}`
  return western
}

function handleDialogCloseAutoFocus(
  event: Event,
  returnFocusRef: RefObject<HTMLElement | null>,
  fallbackFocusRef?: RefObject<HTMLElement | null>,
): void {
  const primary = returnFocusRef.current
  if (primary?.isConnected && primary !== document.body) {
    event.preventDefault()
    primary.focus()
    return
  }
  const fallback = fallbackFocusRef?.current
  if (fallback?.isConnected && fallback !== document.body) {
    event.preventDefault()
    fallback.focus()
  }
}

function CoverRefreshWarning({ retry }: { retry: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 px-4 pt-3 text-sm">
      <span>{t('dutyLocations.cover.refreshFailed')}</span>
      <Button type="button" size="sm" variant="outline" onClick={retry}>{t('common.retry')}</Button>
    </div>
  )
}

export function DutyCoverExtendDialog({ cover, returnFocusRef, fallbackFocusRef, onClose, retryCover }: ActionProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const id = useId()
  const formatters = useMemo(() => manageDateFormatters(i18n.language), [i18n.language])

  const currentThresholdMs = cover.whole_days
    ? parseUtcMs(cover.requested_end_at)
    : Math.max(parseUtcMs(cover.requested_end_at), parseUtcMs(cover.ends_at))

  // Whole-day requested_end_at is already exclusive midnight of (current last day + 1),
  // so its Dubai calendar day is the earliest valid new inclusive last day.
  const earliest = useMemo(
    () => dubaiInputParts(cover.whole_days ? currentThresholdMs : currentThresholdMs + 60_000),
    [cover.whole_days, currentThresholdMs],
  )

  const [endDate, setEndDate] = useState(earliest.day)
  const [endTime, setEndTime] = useState(earliest.time)
  const [touched, setTouched] = useState(false)

  const dateValid = isValidIsoDate(endDate)
  const timeValid = cover.whole_days || TIME_24H_RE.test(endTime)
  const candidateBoundary = dateValid && timeValid
    ? coverBoundary(endDate, endTime, 'end', cover.whole_days)
    : null
  const isLater = candidateBoundary !== null && parseUtcMs(candidateBoundary) > currentThresholdMs
  const canSubmit = dateValid && timeValid && isLater

  const validationError = useMemo(() => {
    if (!touched || canSubmit) return null
    if (!dateValid) return t('dutyLocations.cover.manage.invalidDate')
    if (!timeValid) {
      return t('dutyLocations.cover.manage.invalidTime', {
        time: formatters.isAr ? ltr(TIME_EXAMPLE) : TIME_EXAMPLE,
      })
    }
    return t('dutyLocations.cover.errors.extendWindow')
  }, [canSubmit, dateValid, formatters.isAr, t, timeValid, touched])

  const selectedDateLabel = useMemo(() => {
    if (!dateValid) return null
    const instant = Date.parse(`${endDate}T00:00:00${DUBAI_OFFSET}`)
    return t('dutyLocations.cover.manage.selectedDate', { date: formatters.full.format(instant) })
  }, [dateValid, endDate, formatters.full, t])

  const extend = useMutation({
    mutationFn: (endsAt: string) => dutyCoverApi.extend(cover.id, { ends_at: endsAt }),
    onSuccess: () => {
      refreshAfterDutyCoverChange(queryClient, cover.employee_id)
      toast.success(t('dutyLocations.cover.extended'))
      onClose()
    },
  })

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    setTouched(true)
    if (!candidateBoundary || !isLater || retryCover) return
    extend.mutate(candidateBoundary)
  }

  const name = pickEmployeeName(cover, i18n.language)

  return (
    <DialogRoot open onOpenChange={(open) => { if (!open && !extend.isPending) onClose() }}>
      <DialogContent
        returnFocusRef={returnFocusRef}
        onCloseAutoFocus={(event) => handleDialogCloseAutoFocus(event, returnFocusRef, fallbackFocusRef)}
      >
        <DialogHeader className="pe-12">
          <DialogTitle>{t('dutyLocations.cover.extend')}</DialogTitle>
          <DialogDescription>
            <strong className="block font-semibold text-foreground">
              <bdi>{name}</bdi>
              {' · '}
              <bdi dir="ltr" className="font-mono font-normal tabular-nums">{cover.employee_id}</bdi>
            </strong>
            <span className="mt-1 block">
              {t(cover.whole_days ? 'dutyLocations.cover.manage.extendWholeHint' : 'dutyLocations.cover.manage.extendHint')}
            </span>
          </DialogDescription>
        </DialogHeader>
        {retryCover && <CoverRefreshWarning retry={retryCover} />}
        <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-col">
          <fieldset disabled={extend.isPending} className="min-w-0 space-y-3 overflow-y-auto p-4">
            <div className={cover.whole_days ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]'}>
              <div className="grid min-w-0 content-start gap-1.5 text-sm font-medium">
                <label htmlFor={`${id}-date`}>
                  {t(cover.whole_days ? 'dutyLocations.cover.manage.newLastDay' : 'dutyLocations.cover.endDate')}
                </label>
                <Input
                  id={`${id}-date`}
                  type="date"
                  dir="ltr"
                  min={earliest.day}
                  value={endDate}
                  aria-invalid={Boolean(touched && (!dateValid || !isLater))}
                  aria-describedby={selectedDateLabel ? `${id}-selected-date` : undefined}
                  className="tabular-nums rtl:text-end"
                  onChange={(event) => {
                    setTouched(true)
                    setEndDate(event.target.value)
                  }}
                />
                {selectedDateLabel && (
                  <span id={`${id}-selected-date`} className="text-xs font-normal text-muted-foreground">
                    {selectedDateLabel}
                  </span>
                )}
              </div>

              {!cover.whole_days && (
                <div className="grid min-w-0 content-start gap-1.5 text-sm font-medium">
                  <label htmlFor={`${id}-time`}>
                    {t('dutyLocations.cover.manage.endTime24')}
                  </label>
                  <Input
                    id={`${id}-time`}
                    type="text"
                    inputMode="numeric"
                    dir="ltr"
                    placeholder={TIME_EXAMPLE}
                    maxLength={5}
                    value={endTime}
                    aria-invalid={Boolean(touched && (!timeValid || !isLater))}
                    className="font-mono tabular-nums rtl:text-end"
                    onChange={(event) => {
                      setTouched(true)
                      setEndTime(normalizeTime24Input(event.target.value))
                    }}
                  />
                </div>
              )}
            </div>

            {validationError && (
              <p role="alert" className="text-sm text-destructive-text">{validationError}</p>
            )}
            {extend.error && (
              <p role="alert" className="text-sm text-destructive-text">{dutyCoverErrorMessage(extend.error)}</p>
            )}
          </fieldset>
          <div className="flex flex-wrap justify-end gap-2 border-t border-border px-4 py-3">
            <Button type="button" variant="outline" onClick={onClose} disabled={extend.isPending}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={extend.isPending || !canSubmit || Boolean(retryCover)}>
              {t(extend.isPending ? 'common.loading' : 'dutyLocations.cover.extend')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  )
}

export function DutyCoverConfirmDialog({ cover, action, returnFocusRef, fallbackFocusRef, onClose, onLetter, onCompleted, retryCover }: ActionProps & {
  action: Exclude<DutyCoverAction, 'extend'>
  onLetter: (result: DutyCoverLetter) => void
  onCompleted?: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const { user } = useAuth()
  const defaultsKey = coverLetterDefaultsKey(user?.id ?? 0)
  const [defaults] = useState(() => loadTransferDefaults(defaultsKey))
  const letterForm = useForm<{ recipient_id: number | null; manager_id: number | null; cc: string[] }>({
    defaultValues: { recipient_id: defaults.recipientId, manager_id: defaults.managerId, cc: defaults.cc },
  })
  const confirm = useMutation({
    mutationFn: async () => {
      if (action === 'letter') {
        const { recipient_id, manager_id, cc } = letterForm.getValues()
        return dutyCoverApi.letter(cover.id, { recipient_id, manager_id, cc: cc.length ? cc : null })
      }
      await (action === 'return' ? dutyCoverApi.returnEarly(cover.id) : dutyCoverApi.cancel(cover.id))
      return null
    },
    onSuccess: (result) => {
      if (result) {
        const { recipient_id, manager_id, cc } = letterForm.getValues()
        saveTransferDefaults({ recipientId: recipient_id, managerId: manager_id, cc }, defaultsKey)
        void refreshDutyCoverRows(queryClient)
        onLetter(result)
        toast.success(t('dutyLocations.cover.letterIssued'))
      } else {
        refreshAfterDutyCoverChange(queryClient, cover.employee_id)
        toast.success(t(action === 'return' ? 'dutyLocations.cover.returned' : 'dutyLocations.cover.cancelled'))
        onCompleted?.()
      }
      onClose()
    },
  })
  const label = t(`dutyLocations.cover.${action}`)
  const name = pickEmployeeName(cover, i18n.language)
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open && !confirm.isPending) onClose() }}>
      <DialogContent
        returnFocusRef={returnFocusRef}
        onCloseAutoFocus={(event) => handleDialogCloseAutoFocus(event, returnFocusRef, fallbackFocusRef)}
      >
        <DialogHeader className="pe-12">
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            <strong className="block font-semibold text-foreground">
              <bdi>{name}</bdi>
              {' · '}
              <bdi dir="ltr" className="font-mono font-normal tabular-nums">{cover.employee_id}</bdi>
            </strong>
            <span className="mt-1 block">{t(`dutyLocations.cover.${action}Hint`)}</span>
          </DialogDescription>
        </DialogHeader>
        {retryCover && <CoverRefreshWarning retry={retryCover} />}
        {action === 'letter' && (
          <FormProvider {...letterForm}>
            <fieldset disabled={confirm.isPending} className="min-w-0 px-4 pt-3">
              <DutyCoverLetterFields />
            </fieldset>
          </FormProvider>
        )}
        {confirm.error && <p role="alert" className="px-4 pt-3 text-sm text-destructive-text">{dutyCoverErrorMessage(confirm.error)}</p>}
        <div className="flex flex-wrap justify-end gap-2 px-4 py-3">
          <Button type="button" variant="outline" disabled={confirm.isPending} onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            type="button"
            variant={action === 'letter' ? 'default' : 'destructive'}
            disabled={confirm.isPending || Boolean(retryCover)}
            onClick={() => confirm.mutate()}
          >
            {confirm.isPending ? t('common.loading') : label}
          </Button>
        </div>
      </DialogContent>
    </DialogRoot>
  )
}
