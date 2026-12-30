/**
 * Rows of people and vehicles being typed or scanned into a permit, before they are
 * saved. Kept apart from the editors so the form and the detail dialog share the rules
 * on what is still missing.
 */
import type { PermitPersonCreate, PermitPersonRead, PermitVehicleCreate, PermitVehicleRead } from '@/lib/api'

import { EMIRATES } from './emirates'

/** What the last scan of a row gave: `partial` read some fields, `failed` read none. */
export type ScanState = 'idle' | 'reading' | 'read' | 'partial' | 'failed'

/** What ties a row to an entry already on the permit. New rows have none of it. */
interface SavedEntry<T> {
  id?: number
  /** The entry as the permit has it, to tell what was changed. */
  saved?: T
  /** The scan already on the permit; `file` replaces it. */
  docName?: string | null
}

export interface PersonRow extends SavedEntry<PermitPersonCreate> {
  key: string
  name: string
  uae_id: string
  role: string
  nationality: string
  /** The ID card scan, uploaded once the person is saved. */
  file: File | null
  scan: ScanState
  /** What the scan filled, to tell it from what was typed. */
  filled?: Partial<Record<string, string>>
  /** What the scan could fill on an entry already on the permit, if the person wants it. */
  offered?: Partial<Record<string, string>>
}

export interface VehicleRow extends SavedEntry<PermitVehicleCreate> {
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
  filled?: Partial<Record<string, string>>
  offered?: Partial<Record<string, string>>
  /** Cells of a pasted line that could not be understood, by the field they were for. */
  unread?: Partial<Record<'plate_emirate' | 'reg_expiry', string>>
}

export type RowsUpdate<T> = (update: (rows: T[]) => T[]) => void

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
  row.id === undefined && !row.name.trim() && !row.uae_id.trim() && !row.role.trim() && !row.nationality.trim() && !row.file

/** Pasted cells of the row that were not understood, and are not filled in yet. */
export const unreadCells = (row: VehicleRow): string[] =>
  (['plate_emirate', 'reg_expiry'] as const).flatMap((field) => {
    const cell = row.unread?.[field]
    return cell && !row[field] ? [cell] : []
  })

export const isBlankVehicle = (row: VehicleRow): boolean =>
  row.id === undefined && [row.plate_no, row.plate_emirate, row.plate_category, row.traffic_no, row.make_model, row.colour, row.reg_expiry]
    .every((value) => !value.trim()) && !row.file && unreadCells(row).length === 0

export type PersonField = 'name' | 'uaeId' | 'role'

/** Required fields the row still needs. A blank row is not a person yet, so it needs none. */
export function missingFields(row: PersonRow): PersonField[] {
  if (isBlankPerson(row)) return []
  const missing: PersonField[] = []
  // Older permits lack some of these. That must not stop an unrelated edit.
  if (!row.name.trim()) missing.push('name')
  if (!row.uae_id.trim() && (!row.saved || row.saved.uae_id)) missing.push('uaeId')
  if (!row.role.trim() && (!row.saved || row.saved.role)) missing.push('role')
  return missing
}

export const PERSON_SCAN_FIELDS = ['name', 'uae_id', 'nationality'] as const
export const VEHICLE_SCAN_FIELDS = [
  'plate_no', 'plate_emirate', 'plate_category', 'traffic_no', 'make_model', 'colour', 'reg_expiry',
] as const

/** The vehicle fields that offer wording already used on permits. */
export const VEHICLE_SUGGESTED = ['plate_category', 'make_model', 'colour'] as const

type ScanFields<K extends string> = Record<K, string> & {
  id?: number
  offered?: Partial<Record<string, string>>
  file: File | null
  scan: ScanState
  filled?: Partial<Record<string, string>>
}

/** Attach a scan that is about to be read. What an earlier scan filled goes with that
 *  scan, or the row would mix two cards; what was typed stays. */
export function startScan<K extends string, T extends ScanFields<K>>(row: T, file: File, fields: readonly K[]): T {
  const kept = Object.fromEntries(
    fields.map((field) => [field, row.filled?.[field] === row[field] ? '' : row[field]]),
  )
  return { ...row, ...kept, file, scan: 'reading', filled: {}, offered: undefined }
}

/** Fill the empty fields with what the scan read; typed and corrected values stay. On an
 *  entry already on the permit it is only offered: a changed detail makes the letter again.
 *  An answer for a scan that was replaced meanwhile is dropped. */
export function finishScan<K extends string, T extends ScanFields<K>>(
  row: T,
  file: File,
  scan: ScanState,
  fields: readonly K[],
  read: { [F in K]?: string | null } = {},
): T {
  if (row.file !== file) return row
  const filled = Object.fromEntries(
    fields.flatMap((field) => {
      const value = read[field]?.trim()
      return value && !row[field].trim() ? [[field, value]] : []
    }),
  )
  if (row.id !== undefined) return { ...row, scan, offered: Object.keys(filled).length > 0 ? filled : undefined }
  return { ...row, ...filled, filled, scan }
}

/** What the scan can still fill: fields that are empty now. */
export const offeredBy = (row: PersonRow | VehicleRow): [string, string][] =>
  Object.entries(row.offered ?? {}).flatMap(([field, value]) =>
    value && !String(row[field as keyof typeof row] ?? '').trim() ? [[field, value]] : [])

export function acceptOffered<T extends PersonRow | VehicleRow>(row: T): T {
  // Chosen by the person, so another scan does not take them away again as `filled`.
  return { ...row, ...Object.fromEntries(offeredBy(row)), offered: undefined }
}

/** The row as typed, for someone who may no longer attach scans. */
export const withoutScan = <T extends PersonRow | VehicleRow>(row: T): T => ({
  ...row, file: null, scan: 'idle', filled: undefined, offered: undefined,
})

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

export function savedPerson(person: PermitPersonRead): PersonRow {
  const row = newPerson({
    id: person.id,
    name: person.name,
    uae_id: person.uae_id ?? '',
    role: person.role ?? '',
    nationality: person.nationality ?? '',
    docName: person.id_doc_name,
  })
  return { ...row, saved: personPayload(row) }
}

export function savedVehicle(vehicle: PermitVehicleRead): VehicleRow {
  const row = newVehicle({
    id: vehicle.id,
    plate_no: vehicle.plate_no ?? '',
    plate_emirate: vehicle.plate_emirate ?? '',
    make_model: vehicle.make_model ?? '',
    colour: vehicle.colour ?? '',
    plate_category: vehicle.plate_category ?? '',
    traffic_no: vehicle.traffic_no ?? '',
    reg_expiry: vehicle.reg_expiry ?? '',
    docName: vehicle.license_doc_name,
  })
  return { ...row, saved: vehiclePayload(row) }
}

export const hasScan = (row: PersonRow | VehicleRow): boolean => Boolean(row.file ?? row.docName)

/** A new row, or a saved one whose details (not only its scan) were changed. */
export const isChanged = <T extends object>(saved: T | undefined, now: T): boolean =>
  !saved || (Object.keys(now) as (keyof T)[]).some((field) => (now[field] ?? '') !== (saved[field] ?? ''))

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

const PLATE_HEADING = /^(plate|plate no\.?|plate number|اللوحة|رقم اللوحة)$/i

/** `2027/03/14`, `14/03/2027` or `14-3-2027`, as the date field wants it. */
function isoDate(text: string): string {
  const parts = latinDigits(text).split(/[-/.]/).map((part) => part.trim())
  if (parts.length !== 3 || !parts.every((part) => /^\d+$/.test(part))) return ''
  const [year, month, day] = parts[0].length === 4 ? parts : [parts[2], parts[1], parts[0]]
  const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  const date = new Date(`${iso}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(iso) ? iso : ''
}

/** Hamza, ta marbuta, spaces and case do not make another emirate. */
const emirateKey = (text: string): string =>
  text.toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/[\s.-]/g, '')
/** Plate codes, most of them also in backend `core/extraction/vehicle_licence.py`. */
const EMIRATE_CODES: Record<string, string> = {
  auh: 'أبوظبي', ad: 'أبوظبي', dxb: 'دبي', shj: 'الشارقة', ajm: 'عجمان', uaq: 'أم القيوين', rak: 'رأس الخيمة', fuj: 'الفجيرة',
}
const EMIRATE_NAMES = new Map(EMIRATES.flatMap(({ value, label }) => label.split(' — ').map((name) => [emirateKey(name), value])))

function emirateOf(text: string): string {
  const typed = emirateKey(text)
  return EMIRATE_NAMES.get(typed) ?? EMIRATE_CODES[typed] ?? ''
}

/** Vehicles pasted from a spreadsheet, in the order of the letter's vehicles table. */
export function parsePastedVehicles(text: string): VehicleRow[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.split('\t').map((cell) => cell.trim()))
    .filter((cells) => cells.some(Boolean))
  if (lines.length > 0 && PLATE_HEADING.test(lines[0][0])) lines.shift()
  return lines.map(([plate = '', emirate = '', category = '', traffic = '', make = '', colour = '', expiry = '']) => {
    const [plate_emirate, reg_expiry] = [emirateOf(emirate), isoDate(expiry)]
    const said = (cell: string): string | undefined => (/[\p{L}\p{N}]/u.test(cell) ? cell : undefined)
    return newVehicle({
      plate_no: latinDigits(plate),
      plate_emirate,
      plate_category: category,
      traffic_no: latinDigits(traffic),
      make_model: make,
      colour,
      reg_expiry,
      unread: {
        plate_emirate: plate_emirate ? undefined : said(emirate),
        reg_expiry: reg_expiry ? undefined : said(expiry),
      },
    })
  })
}
