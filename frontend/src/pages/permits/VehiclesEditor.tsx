/**
 * VehiclesEditor — the vehicles being added to a permit, typed or read from the licence.
 * It asks for the columns of the letter's vehicles table and nothing else, in that order.
 */
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'

import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { EMIRATES } from './emirates'
import { rosterInputCls } from './PeopleEditor'
import { accessGuard } from './lostAccess'
import { RosterSuggestions, RosterTools } from './RosterTools'
import { ScanSlot } from './ScanSlot'
import {
  VEHICLE_SCAN_FIELDS,
  VEHICLE_SUGGESTED,
  acceptOffered,
  finishScan,
  isBlankVehicle,
  newVehicle,
  offeredBy,
  parsePastedVehicles,
  startScan,
  type RowsUpdate,
  type VehicleRow,
} from './rosterRows'
import { useScanQueue } from './useScanQueue'

const TEXT_FIELDS: { field: 'plate_category' | 'traffic_no' | 'make_model' | 'colour'; label: string }[] = [
  { field: 'plate_category', label: 'permits.vehicle.plateCategory' },
  { field: 'traffic_no', label: 'permits.vehicle.trafficNo' },
  { field: 'make_model', label: 'permits.vehicle.makeModel' },
  { field: 'colour', label: 'permits.vehicle.colour' },
]
const fieldCls = 'flex min-w-0 flex-col gap-1'

async function readLicence(qc: QueryClient, file: File): Promise<(row: VehicleRow) => VehicleRow> {
  const refused = accessGuard(qc)
  try {
    const result = await api.scanVehicleLicence(file)
    const found = [result.plate_no, result.make_model].filter(Boolean).length
    const state = found === 2 ? 'read' : found === 1 ? 'partial' : 'failed'
    return (row) => finishScan(row, file, state, VEHICLE_SCAN_FIELDS, result)
  } catch (err) {
    if (refused(err)) throw err
    // The scan is still attached; only the reading failed.
    return (row) => finishScan(row, file, 'failed', VEHICLE_SCAN_FIELDS)
  }
}

/** One vehicle: its fields and its licence scan. `onRow` changes the row this card shows. */
export function VehicleFields({
  row,
  onRow,
  onRemove,
  removeLabel,
  suggestId,
  onFile,
}: {
  row: VehicleRow
  onRow: (change: (row: VehicleRow) => VehicleRow) => void
  onRemove: () => void
  removeLabel?: string
  /** The `RosterSuggestions` this row offers. */
  suggestId: string
  /** Reads the licence elsewhere, in turn with others. Left out, it is read at once. */
  onFile?: (file: File) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const set = (field: keyof VehicleRow, value: string): void => onRow((current) => ({ ...current, [field]: value }))

  const unread = (['plate_emirate', 'reg_expiry'] as const).flatMap((field) => {
    const cell = row.unread?.[field]
    return cell && !row[field] ? [[field, cell] as const] : []
  })

  const read = async (file: File): Promise<void> => {
    onRow((current) => startScan(current, file, VEHICLE_SCAN_FIELDS))
    try {
      onRow(await readLicence(qc, file))
    } catch {
      onRow((current) => finishScan(current, file, 'failed', VEHICLE_SCAN_FIELDS))
    }
  }

  return (
    <div className="rounded-lg border border-border p-2.5">
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4 xl:grid-cols-[1fr_1.2fr_.8fr_1fr_1.4fr_.9fr_1.1fr_auto]">
        <label className={fieldCls}>
          <span className="text-xs text-muted-foreground">{t('permits.vehicle.plate')}</span>
          <input
            className={rosterInputCls}
            placeholder={t('permits.vehicle.plate')}
            dir="ltr"
            value={row.plate_no}
            onChange={(e) => set('plate_no', e.target.value)}
          />
        </label>
        <label className={fieldCls}>
          <span className="text-xs text-muted-foreground">{t('permits.vehicle.plateEmirate')}</span>
          <select
            className={cn(rosterInputCls, unread.some(([field]) => field === 'plate_emirate') && 'border-warning')}
            value={row.plate_emirate}
            onChange={(e) => set('plate_emirate', e.target.value)}
          >
            <option value="">—</option>
            {EMIRATES.map((emirate) => (
              <option key={emirate.value} value={emirate.value}>{emirate.label}</option>
            ))}
          </select>
        </label>
        {TEXT_FIELDS.map(({ field, label }) => (
          <label key={field} className={fieldCls}>
            <span className="text-xs text-muted-foreground">{t(label)}</span>
            <input
              className={rosterInputCls}
              placeholder={t(label)}
              dir={field === 'traffic_no' ? 'ltr' : 'auto'}
              list={field === 'traffic_no' ? undefined : `${suggestId}-${field}`}
              value={row[field]}
              onChange={(e) => set(field, e.target.value)}
            />
          </label>
        ))}
        <label className={fieldCls}>
          <span className="text-xs text-muted-foreground">{t('permits.vehicle.regExpiry')}</span>
          <input
            type="date"
            dir="ltr"
            className={cn(rosterInputCls, unread.some(([field]) => field === 'reg_expiry') && 'border-warning')}
            value={row.reg_expiry}
            onChange={(e) => set('reg_expiry', e.target.value)}
          />
        </label>
        <button
          type="button"
          aria-label={removeLabel ?? t('permits.roster.removeRow')}
          className="inline-flex h-11 w-11 items-center justify-center self-end justify-self-end rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-9 md:w-9 lg:col-start-4 xl:col-start-auto"
          onClick={onRemove}
        >
          <Trash2 className="h-4 w-4" aria-hidden />
        </button>
      </div>
      {unread.length > 0 && (
        <p role="status" className="mt-2 text-xs text-warning">
          {t('permits.roster.pasteUnread')}{' '}
          <bdi>{unread.map(([, cell]) => cell).join(i18n.language === 'ar' ? '، ' : ', ')}</bdi>
        </p>
      )}
      <ScanSlot
        file={row.file}
        attached={Boolean(row.docName)}
        state={row.scan}
        document={t('permits.vehicle.licence')}
        action={t('permits.vehicle.scanLicence')}
        needed={!isBlankVehicle(row)}
        offered={offeredBy(row).map(([, value]) => value)}
        onAccept={() => onRow(acceptOffered)}
        onFile={onFile ?? ((file) => void read(file))}
      />
    </div>
  )
}

export function VehiclesEditor({
  rows,
  onRows,
  pasted,
  onPasted,
}: {
  rows: VehicleRow[]
  onRows: RowsUpdate<VehicleRow>
  pasted: string
  onPasted: (text: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const suggestId = useId()
  const queue = useScanQueue<VehicleRow>({
    onRows,
    blank: newVehicle,
    isBlank: isBlankVehicle,
    start: (row, file) => startScan(row, file, VEHICLE_SCAN_FIELDS),
    read: (file) => readLicence(qc, file),
  })

  return (
    <RosterTools
      labels={{
        scan: t('permits.roster.scanManyLicences'),
        paste: t('permits.roster.pasteVehicles'),
        pasteHelp: t('permits.roster.pasteVehiclesHelp'),
        pasteAdd: t('permits.roster.pasteVehiclesAdd'),
        add: t('permits.form.addVehicleRow'),
      }}
      pasted={pasted}
      onPasted={onPasted}
      onPaste={() => {
        const vehicles = parsePastedVehicles(pasted)
        if (vehicles.length) onRows((current) => [...current.filter((row) => !isBlankVehicle(row)), ...vehicles])
      }}
      onFiles={queue.readMany}
      onAdd={() => onRows((current) => [...current, newVehicle()])}
    >
      <RosterSuggestions id={suggestId} fields={VEHICLE_SUGGESTED} />
      {rows.length > 0 && (
        <ul className="flex flex-col gap-2.5">
          {rows.map((row) => (
            <li key={row.key}>
              <VehicleFields
                row={row}
                suggestId={suggestId}
                onRow={(change) => onRows((current) => current.map((other) => (other.key === row.key ? change(other) : other)))}
                onRemove={() => {
                  queue.drop(row.key)
                  onRows((current) => current.filter((other) => other.key !== row.key))
                }}
                onFile={(file) => queue.pick(row.key, file)}
              />
            </li>
          ))}
        </ul>
      )}
    </RosterTools>
  )
}
