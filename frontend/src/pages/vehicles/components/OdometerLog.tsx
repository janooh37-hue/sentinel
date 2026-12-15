import { useId, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Gauge, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { api, type OdometerMonthRead, type OdometerRowRead, type OdometerUpsert } from '@/lib/api'
import { normalizeDigits } from '@/lib/utils'
import { localized } from '@/lib/language'
import { EMPTY_VALUE, formatCount, invalidateVehicleQueries, vehicleErrorMessage } from '../vehicleUtils'
import { AedAmount } from './FineAmount'
import { PlateChip } from './PlateChip'

export function OdometerLog({ data, canEdit, isMobile }: {
  data: OdometerMonthRead
  canEdit: boolean
  isMobile: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const searchId = useId()
  const [query, setQuery] = useState('')
  const needle = searchKey(query)
  const rows = needle
    ? data.rows.filter((row) => searchKey(`${row.plate_label} ${row.vehicle_type_ar ?? ''} ${row.vehicle_type_en ?? ''}`).includes(needle))
    : data.rows
  const headings = ['plate', 'openingKm', 'closingKm', 'kmDriven', 'maintenanceCount', 'cost']
  return (
    <>
      {data.rows.length > 0 && (
        <div className="relative mx-3 my-3 max-w-md">
          <Search className="pointer-events-none absolute inset-y-0 start-2.5 my-auto h-3.5 w-3.5 text-muted-foreground" aria-hidden />
          <label className="sr-only" htmlFor={searchId}>{t('vehicles.odometerSearch')}</label>
          <Input
            id={searchId}
            type="search"
            className="ps-8"
            placeholder={t('vehicles.odometerSearch')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      )}
      {data.rows.length === 0 ? (
        <EmptyState icon={Gauge} message={t('vehicles.noActiveVehicles')} />
      ) : rows.length === 0 ? (
        <EmptyState icon={Search} message={t('vehicles.noVehicles')} />
      ) : isMobile ? (
        <div className="divide-y divide-hairline border-t border-hairline">
          {rows.map((row) => <OdometerRow key={rowKey(row)} row={row} canEdit={canEdit} mobile />)}
        </div>
      ) : (
        <section className="overflow-x-auto border-t border-hairline">
          <table className="w-full min-w-[800px] text-sm">
            <caption className="sr-only">{t('vehicles.monthlyLog')}</caption>
            <TableHeader><TableRow>{headings.map((key) => <TableHead key={key}>{t(`vehicles.${key}`)}</TableHead>)}</TableRow></TableHeader>
            <TableBody>{rows.map((row) => <OdometerRow key={rowKey(row)} row={row} canEdit={canEdit} mobile={false} />)}</TableBody>
          </table>
        </section>
      )}
    </>
  )
}

/** Plate digits match however they are typed: Arabic-Indic digits, spaces, or separators. */
function searchKey(text: string): string {
  return normalizeDigits(text).replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()
}

/** Remount only when the month changes; typing in one reading must survive saving the other. */
function rowKey(row: OdometerRowRead): string {
  return `${row.month}:${row.vehicle_id}`
}

function OdometerRow({ row, canEdit, mobile }: { row: OdometerRowRead; canEdit: boolean; mobile: boolean }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const [opening, setOpening] = useState(row.opening_km == null ? '' : String(row.opening_km))
  const [closing, setClosing] = useState(row.closing_km == null ? '' : String(row.closing_km))
  const save = useMutation({
    // Serialize writes per vehicle/month, even if the row remounts. Responses
    // refresh computed totals, never the editable values the operator now owns.
    scope: { id: `odometer:${rowKey(row)}` },
    mutationFn: (body: OdometerUpsert) => api.saveVehicleOdometer(row.vehicle_id, row.month, body),
    onSuccess: () => {
      invalidateVehicleQueries(queryClient, { vehicleId: row.vehicle_id, registers: ['odometer'] })
    },
  })
  const submit = () => {
    if (opening === '' && closing === '') return
    const openingKm = row.opening_from_previous ? row.opening_km : opening === '' ? null : Number(opening)
    const closingKm = closing === '' ? null : Number(closing)
    // Compare with the last queued pair, not stale query data: reverting a
    // value while its first save is in flight is itself a new edit.
    const previous = save.variables ?? row
    if (!save.isError && closingKm === previous.closing_km &&
      (row.opening_from_previous || openingKm === previous.opening_km)) return
    if ((closing !== '' && !/^\d{1,7}$/.test(closing)) || (!row.opening_from_previous && opening !== '' && !/^\d{1,7}$/.test(opening))) {
      toast.error(t('vehicles.odometerInvalidReading'))
      return
    }
    if (openingKm != null && closingKm != null && closingKm < openingKm) {
      toast.error(t('vehicles.odometerClosingBelowOpening'))
      return
    }
    if (row.opening_from_previous && closingKm == null) return
    const body = { closing_km: closingKm, ...(!row.opening_from_previous ? { opening_km: openingKm } : {}) }
    save.mutate(body)
  }
  const reading = (kind: 'opening' | 'closing') => {
    const editable = canEdit && (kind === 'closing' || !row.opening_from_previous)
    const value = kind === 'opening' ? opening : closing
    if (!editable) {
      const number = kind === 'opening' ? row.opening_km : row.closing_km
      return <bdi>{number == null ? EMPTY_VALUE : formatCount(number)}</bdi>
    }
    return <Input
      type="number"
      min={0}
      max={9999999}
      step={1}
      inputMode="numeric"
      aria-label={`${t(kind === 'opening' ? 'vehicles.openingKm' : 'vehicles.closingKm')} · ${row.plate_label}`}
      value={value}
      onChange={(event) => (kind === 'opening' ? setOpening : setClosing)(event.target.value)}
      onBlur={submit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          event.currentTarget.blur()
        }
      }}
      className="h-11 w-full min-w-0 max-w-36 text-start tabular-nums md:h-9"
    />
  }
  const vehicle = (
    <div className="flex flex-col items-start gap-1">
      <PlateChip plate={row.plate_label} size="sm" />
      <span className="text-xs text-muted-foreground" dir="auto">
        {localized(row.vehicle_type_ar, row.vehicle_type_en, i18n.language) || EMPTY_VALUE}
      </span>
      {save.isPending && (
        <span role="status" className="text-xs text-muted-foreground">
          {t('vehicles.odometerSaving')}
        </span>
      )}
      {canEdit && save.isError && (
        <div className="flex max-w-64 flex-wrap items-center gap-x-2 whitespace-normal">
          <span role="alert" className="text-xs text-destructive">{t('vehicles.odometerUnsaved')}</span>
          <Button type="button" variant="link" size="sm" className="px-0" onClick={submit}
            aria-label={`${t('vehicles.retry')} · ${row.plate_label}`}>
            {t('vehicles.retry')}
          </Button>
          <span className="basis-full text-xs text-muted-foreground" dir="auto">{vehicleErrorMessage(save.error)}</span>
        </div>
      )}
    </div>
  )
  const values = [
    reading('opening'),
    reading('closing'),
    <bdi key="distance">
      {row.km_driven == null ? EMPTY_VALUE : formatCount(row.km_driven)}
    </bdi>,
    <bdi key="count">{formatCount(row.maintenance_count)}</bdi>,
    <AedAmount key="cost" value={row.maintenance_cost} size="sm" />,
  ]
  if (mobile) return (
    <article className="p-3">
      {vehicle}
      <dl className="mt-3 grid grid-cols-2 gap-3">
        {values.map((value, index) => (
          <div key={index}>
            <dt className="mb-1 text-xs text-muted-foreground">
              {t(`vehicles.${['openingKm', 'closingKm', 'kmDriven', 'maintenanceCount', 'cost'][index]}`)}
            </dt>
            <dd className="text-sm">{value}</dd>
          </div>
        ))}
      </dl>
    </article>
  )
  return (
    <TableRow>
      <TableCell>{vehicle}</TableCell>
      {values.map((value, index) => <TableCell key={index}>{value}</TableCell>)}
    </TableRow>
  )
}
