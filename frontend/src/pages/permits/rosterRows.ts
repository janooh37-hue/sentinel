/**
 * Rows of people and vehicles being typed or scanned into a permit, before they are
 * saved. Kept apart from the editors so the form and the detail dialog share the rules
 * on what is still missing.
 */
import type { PermitPersonCreate, PermitVehicleCreate } from '@/lib/api'

/** What the last scan of a row gave: `partial` read some fields, `failed` read none. */
export type ScanState = 'idle' | 'reading' | 'read' | 'partial' | 'failed'

export interface PersonRow {
  key: string
  name: string
  uae_id: string
  role: string
  nationality: string
  /** The ID card scan, uploaded once the person is saved. */
  file: File | null
  scan: ScanState
}

export interface VehicleRow {
  key: string
  plate_no: string
  plate_emirate: string
  make_model: string
  driver_name: string
  colour: string
  vehicle_type: string
  plate_category: string
  traffic_no: string
  reg_expiry: string
  file: File | null
  scan: ScanState
}

let sequence = 0

export function newPerson(values: Partial<PersonRow> = {}): PersonRow {
  return { name: '', uae_id: '', role: '', nationality: '', file: null, scan: 'idle', ...values, key: `p${sequence++}` }
}

export function newVehicle(values: Partial<VehicleRow> = {}): VehicleRow {
  return {
    plate_no: '', plate_emirate: '', make_model: '', driver_name: '', colour: '', vehicle_type: '',
    plate_category: '', traffic_no: '', reg_expiry: '', file: null, scan: 'idle', ...values, key: `v${sequence++}`,
  }
}

export const isBlankPerson = (row: PersonRow): boolean =>
  !row.name.trim() && !row.uae_id.trim() && !row.role.trim() && !row.nationality.trim() && !row.file

export const isBlankVehicle = (row: VehicleRow): boolean =>
  !row.plate_no.trim() && !row.make_model.trim() && !row.file

export type PersonField = 'name' | 'uaeId' | 'role'

/** Required fields the row still needs. A blank row is not a person yet, so it needs none. */
export function missingFields(row: PersonRow): PersonField[] {
  if (isBlankPerson(row)) return []
  const missing: PersonField[] = []
  if (!row.name.trim()) missing.push('name')
  if (!row.uae_id.trim()) missing.push('uaeId')
  if (!row.role.trim()) missing.push('role')
  return missing
}

/** Keep what the scan read; a field it could not read keeps what was typed. */
export function withScan<T extends object>(row: T, read: { [K in keyof T]?: string | null }): T {
  const found = Object.entries(read).filter(([, value]) => typeof value === 'string' && value.trim() !== '')
  return { ...row, ...Object.fromEntries(found) }
}

export const personPayload = (row: PersonRow): PermitPersonCreate => ({
  name: row.name.trim(),
  uae_id: row.uae_id.trim(),
  role: row.role.trim(),
  nationality: row.nationality.trim() || null,
})

export const vehiclePayload = (row: VehicleRow): PermitVehicleCreate => ({
  plate_no: row.plate_no.trim() || null,
  plate_emirate: row.plate_emirate.trim() || null,
  make_model: row.make_model.trim() || null,
  driver_name: row.driver_name.trim() || null,
  colour: row.colour.trim() || null,
  vehicle_type: row.vehicle_type.trim() || null,
  plate_category: row.plate_category.trim() || null,
  traffic_no: row.traffic_no.trim() || null,
  reg_expiry: row.reg_expiry || null,
})

const ID_CELL = /^784[\d\s-]{12,}$/
const latinDigits = (text: string): string =>
  text.replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))

/**
 * People pasted from a spreadsheet: one per line, cells separated by tabs. The ID number
 * is found by its shape; the other cells are name, job, nationality in that order.
 */
export function parsePastedPeople(text: string): PersonRow[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.split('\t').map((cell) => cell.trim()))
    .filter((cells) => cells.some(Boolean))
    .map((cells) => {
      const at = cells.findIndex((cell) => ID_CELL.test(latinDigits(cell)))
      const uaeId = at < 0 ? '' : latinDigits(cells[at])
      // A leading row number is not a name.
      const rest = cells.filter((cell, index) => index !== at && !(index === 0 && /^[\d٠-٩]{1,3}$/.test(cell)))
      return newPerson({ name: rest[0] ?? '', uae_id: uaeId, role: rest[1] ?? '', nationality: rest[2] ?? '' })
    })
    // A header line has no ID number and names its columns.
    .filter((row, index) => !(index === 0 && !row.uae_id && /^(name|full name|الاسم|الاسم الكامل)$/i.test(row.name)))
}
