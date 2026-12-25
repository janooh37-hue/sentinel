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
  colour: string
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
    plate_no: '', plate_emirate: '', make_model: '', colour: '', plate_category: '',
    traffic_no: '', reg_expiry: '', file: null, scan: 'idle', ...values, key: `v${sequence++}`,
  }
}

export const isBlankPerson = (row: PersonRow): boolean =>
  !row.name.trim() && !row.uae_id.trim() && !row.role.trim() && !row.nationality.trim() && !row.file

export const isBlankVehicle = (row: VehicleRow): boolean =>
  [row.plate_no, row.plate_emirate, row.plate_category, row.traffic_no, row.make_model, row.colour, row.reg_expiry]
    .every((value) => !value.trim()) && !row.file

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
  colour: row.colour.trim() || null,
  plate_category: row.plate_category.trim() || null,
  traffic_no: row.traffic_no.trim() || null,
  reg_expiry: row.reg_expiry || null,
})

const ID_CELL = /^784[\d\s-]{12,}$/
const NAME_HEADING = /^(name|full name|الاسم|الاسم الكامل)$/i
const latinDigits = (text: string): string =>
  text.replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
const idColumn = (cells: string[]): number => cells.findIndex((cell) => ID_CELL.test(latinDigits(cell)))

/**
 * People pasted from a spreadsheet: one per line, cells separated by tabs. The ID number
 * is found by its shape; the other cells are name, nationality, job, as in the letter's table.
 */
export function parsePastedPeople(text: string): PersonRow[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.split('\t').map((cell) => cell.trim()))
    .filter((cells) => cells.some(Boolean))
  if (lines.length > 0 && idColumn(lines[0]) < 0 && lines[0].some((cell) => NAME_HEADING.test(cell))) lines.shift()
  const sharedColumn = lines.map(idColumn).find((column) => column >= 0)

  return lines.map((cells) => {
    // A leading row number is not a name.
    const first = /^[\d٠-٩]{1,3}$/.test(cells[0]) ? 1 : 0
    let at = idColumn(cells)
    if (at < 0) {
      // An empty or mistyped ID keeps its column, or the cells after it would move up one.
      const column = sharedColumn ?? first + 1
      if (column < cells.length && !/\p{L}/u.test(cells[column])) at = column
    }
    const rest = cells.filter((_, index) => index >= first && index !== at)
    return newPerson({
      name: rest[0] ?? '',
      uae_id: at < 0 ? '' : latinDigits(cells[at]),
      nationality: rest[1] ?? '',
      role: rest[2] ?? '',
    })
  })
}
