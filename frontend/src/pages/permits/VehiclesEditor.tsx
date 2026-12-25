/**
 * VehiclesEditor — the vehicles being added to a permit, typed or read from the licence.
 * It asks for the columns of the letter's vehicles table and nothing else, in that order.
 */
import { useTranslation } from 'react-i18next'
import { Plus, Trash2 } from 'lucide-react'

import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { EMIRATES } from './emirates'
import { rosterInputCls, type RowsUpdate } from './PeopleEditor'
import { ScanSlot } from './ScanSlot'
import { isBlankVehicle, newVehicle, withScan, type VehicleRow } from './rosterRows'

const TEXT_FIELDS: { field: 'plate_category' | 'traffic_no' | 'make_model' | 'colour'; label: string }[] = [
  { field: 'plate_category', label: 'permits.vehicle.plateCategory' },
  { field: 'traffic_no', label: 'permits.vehicle.trafficNo' },
  { field: 'make_model', label: 'permits.vehicle.makeModel' },
  { field: 'colour', label: 'permits.vehicle.colour' },
]
const fieldCls = 'flex min-w-0 flex-col gap-1'

/** One vehicle: its fields and its licence scan. `onRow` changes the row this card shows. */
export function VehicleFields({
  row,
  onRow,
  onRemove,
  removeLabel,
}: {
  row: VehicleRow
  onRow: (change: (row: VehicleRow) => VehicleRow) => void
  onRemove: () => void
  removeLabel?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const set = (field: keyof VehicleRow, value: string): void => onRow((current) => ({ ...current, [field]: value }))

  const read = async (file: File): Promise<void> => {
    onRow((current) => ({ ...current, file, scan: 'reading' }))
    // A scan replaced or cleared while it was being read must not fill the row.
    const onScan = (change: (row: VehicleRow) => VehicleRow): void =>
      onRow((current) => (current.file === file ? change(current) : current))
    try {
      const result = await api.scanVehicleLicence(file)
      const found = [result.plate_no, result.make_model].filter(Boolean).length
      const { plate_no, plate_emirate, plate_category, traffic_no, make_model, colour, reg_expiry } = result
      const values = { plate_no, plate_emirate, plate_category, traffic_no, make_model, colour, reg_expiry }
      onScan((current) => ({
        ...withScan(current, values),
        scan: found === 2 ? 'read' : found === 1 ? 'partial' : 'failed',
      }))
    } catch {
      onScan((current) => ({ ...current, scan: 'failed' }))
    }
  }

  return (
    <div className="rounded-lg border border-border p-2.5">
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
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
            className={rosterInputCls}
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
            className={rosterInputCls}
            value={row.reg_expiry}
            onChange={(e) => set('reg_expiry', e.target.value)}
          />
        </label>
        <button
          type="button"
          aria-label={removeLabel ?? t('permits.roster.removeRow')}
          className="inline-flex h-11 w-11 items-center justify-center self-end justify-self-end rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-9 md:w-9 lg:col-start-4"
          onClick={onRemove}
        >
          <Trash2 className="h-4 w-4" aria-hidden />
        </button>
      </div>
      <ScanSlot
        file={row.file}
        state={row.scan}
        document={t('permits.vehicle.licence')}
        action={t('permits.vehicle.scanLicence')}
        needed={!isBlankVehicle(row)}
        onFile={(file) => void read(file)}
      />
    </div>
  )
}

export function VehiclesEditor({ rows, onRows }: { rows: VehicleRow[]; onRows: RowsUpdate<VehicleRow> }): React.JSX.Element {
  const { t } = useTranslation()

  return (
    <div className="flex flex-col gap-3">
      <Button type="button" variant="outline" size="sm" className="h-11 self-start md:h-9" onClick={() => onRows((current) => [...current, newVehicle()])}>
        <Plus className="me-1.5 h-4 w-4" aria-hidden />
        {t('permits.form.addVehicleRow')}
      </Button>
      {rows.length > 0 && (
        <ul className="flex flex-col gap-2.5">
          {rows.map((row) => (
            <li key={row.key}>
              <VehicleFields
                row={row}
                onRow={(change) => onRows((current) => current.map((other) => (other.key === row.key ? change(other) : other)))}
                onRemove={() => onRows((current) => current.filter((other) => other.key !== row.key))}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
