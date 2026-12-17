/**
 * Shared helpers for the Vehicles module — badge tones, money/date formatting,
 * plate parsing, license-window defaults, the fixed vehicle-class list, upload
 * accept strings, the query-key map every mutation invalidates, and the
 * error-code → locale mapping the dialogs surface.
 *
 * Framework-free (no JSX) so the hub, the vehicle file, the registers, the
 * dialogs and the printable letters all apply exactly the same rules. Modeled
 * on `pages/permits/permitUtils.ts`.
 */

import type { QueryClient } from '@tanstack/react-query'
import vehicleClassCatalog from '../../../../backend/templates/vehicle_classes.json'

import type { BadgeProps } from '@/components/ui/badge'
import { apiErrorMessage } from '@/lib/api'
import type {
  VehicleAccidentInsurance,
  VehicleAccidentRead,
  VehicleAvailabilityStatus,
  VehicleCleanliness,
  VehicleConditionStatus,
  VehicleDamageZone,
  VehicleFileRead,
  VehicleFuelLevel,
  VehicleListItem,
  VehicleMovementStatus,
  VehicleSiteRead,
} from '@/lib/api'
import { formatNumber, isArabic, localized } from '@/lib/language'
import { parseUtcMs } from '@/lib/time'
import { normalizeDigits } from '@/lib/utils'

/** The Badge tones this module may use — derived from the design system so a
 *  new token in `badge-variants.ts` is immediately available here. */
export type VehicleTone = NonNullable<BadgeProps['tone']>

export type ExpiryStatus = 'valid' | 'due' | 'expired'
export type DueState = 'overdue' | 'due' | 'scheduled'
export type AccidentStatus = 'open' | 'closed'
export type MaintenanceType = 'service' | 'repair' | 'tires' | 'other'
export type PaymentStatus = 'unknown' | 'unpaid' | 'paid'
export type ClaimStatus = 'not_submitted' | 'submitted' | 'under_repair' | 'settled'
export type CostPayer = 'insurer' | 'company' | 'driver'
export const CLAIM_STATUSES: readonly ClaimStatus[] = [
  'not_submitted',
  'submitted',
  'under_repair',
  'settled',
]
export const COST_PAYERS: readonly CostPayer[] = ['insurer', 'company', 'driver']

export const FUEL_LEVELS: readonly VehicleFuelLevel[] = [
  'empty',
  'quarter',
  'half',
  'three_quarters',
  'full',
]
export const CLEANLINESS_LEVELS: readonly VehicleCleanliness[] = [
  'clean',
  'acceptable',
  'dirty',
]
export const CONDITION_STATUSES: readonly VehicleConditionStatus[] = ['no_damage', 'damaged']
export const DAMAGE_ZONES: readonly VehicleDamageZone[] = [
  'front_bumper',
  'hood',
  'windshield',
  'roof',
  'rear_window',
  'trunk',
  'rear_bumper',
  'left_front_fender',
  'left_front_door',
  'left_rear_door',
  'left_rear_quarter',
  'right_front_fender',
  'right_front_door',
  'right_rear_door',
  'right_rear_quarter',
]

/** The narrow `t` shape the helpers need — assignable from i18next's `t`. */
export type Translate = (key: string, options?: Record<string, unknown>) => string

/** The em-dash the module prints wherever a record has no value. Matches the
 *  DOCX templates, which print «—» for a withheld or absent field. */
export const EMPTY_VALUE = '—'

// ── Badge tones ─────────────────────────────────────────────────────────────
// One mapping per state family. Colour is never the only signal: every badge
// also carries its own translated label (see VehicleStatusBadge).

export function expiryTone(status: ExpiryStatus): VehicleTone {
  switch (status) {
    case 'valid':
      return 'active'
    case 'due':
      return 'warning'
    case 'expired':
      return 'danger'
  }
}

export function dueTone(state: DueState): VehicleTone {
  switch (state) {
    case 'overdue':
      return 'danger'
    case 'due':
      return 'warning'
    case 'scheduled':
      return 'info'
  }
}

export function accidentTone(status: AccidentStatus): VehicleTone {
  return status === 'open' ? 'warning' : 'active'
}

/** `unknown` (pre-migration history, not yet classified) reads as neutral,
 *  never as an alarm — it is a data gap, not an overdue debt. */
export function paymentTone(status: PaymentStatus): VehicleTone {
  switch (status) {
    case 'paid':
      return 'active'
    case 'unpaid':
      return 'warning'
    case 'unknown':
      return 'neutral'
  }
}

/** Where the insurance claim on an accident report stands. */
export function claimTone(status: ClaimStatus): VehicleTone {
  switch (status) {
    case 'not_submitted':
      return 'neutral'
    case 'submitted':
      return 'info'
    case 'under_repair':
      return 'warning'
    case 'settled':
      return 'active'
  }
}

export function movementTone(status: VehicleMovementStatus | VehicleAvailabilityStatus): VehicleTone {
  return status === 'out' ? 'warning' : 'active'
}

export function conditionTone(status: VehicleConditionStatus): VehicleTone {
  return status === 'damaged' ? 'danger' : 'active'
}

export function cleanlinessTone(level: VehicleCleanliness): VehicleTone {
  switch (level) {
    case 'clean':
      return 'active'
    case 'acceptable':
      return 'info'
    case 'dirty':
      return 'warning'
  }
}

/** The form's working copy: `''` is «not set». */
export interface InsuranceDraft {
  claim_no: string
  claim_status: ClaimStatus | ''
  insurer: string
  repair_garage: string
  cost_payer: CostPayer | ''
}

export const EMPTY_INSURANCE: InsuranceDraft = {
  claim_no: '',
  claim_status: '',
  insurer: '',
  repair_garage: '',
  cost_payer: '',
}

export function insuranceDraftOf(accident: VehicleAccidentRead): InsuranceDraft {
  return {
    claim_no: accident.claim_no ?? '',
    claim_status: accident.claim_status ?? '',
    insurer: accident.insurer ?? '',
    repair_garage: accident.repair_garage ?? '',
    cost_payer: accident.cost_payer ?? '',
  }
}

export function insurancePayload(draft: InsuranceDraft): VehicleAccidentInsurance {
  return {
    claim_no: draft.claim_no.trim() || null,
    claim_status: draft.claim_status || null,
    insurer: draft.insurer.trim() || null,
    repair_garage: draft.repair_garage.trim() || null,
    cost_payer: draft.cost_payer || null,
  }
}

export function hasInsurance(accident: VehicleAccidentRead): boolean {
  return Boolean(
    accident.claim_no ||
      accident.claim_status ||
      accident.insurer ||
      accident.repair_garage ||
      accident.cost_payer,
  )
}

// ── Language ────────────────────────────────────────────────────────────────

/** Label for an employee that may be unassigned (imported EVG fines have no
 *  driver): the localized name, else the caller's «Unassigned» copy. */
export function employeeLabel(
  row: { employee_id: string | null; employee_name_ar?: string | null; employee_name_en?: string | null },
  language: string,
  unassigned: string,
): string {
  if (!row.employee_id) return unassigned
  return localized(row.employee_name_ar, row.employee_name_en, language) || row.employee_id
}

// ── Numbers, money, dates ───────────────────────────────────────────────────

const COUNT_FMT = new Intl.NumberFormat('en-US', {
  numberingSystem: 'latn',
  maximumFractionDigits: 0,
})

/** A count or a distance, grouped, in Latin digits in both languages — the
 *  Vehicle Services rule for every number on screen. */
export function formatCount(value: number): string {
  return COUNT_FMT.format(value)
}

/** Whole dirhams, with the currency word after the amount in both languages
 *  («17,975 AED» / «١٧٩٧٥ د.إ»). Wrap in `<bdi>` at the render site. */
export function formatAed(value: number, language: string): string {
  return `${formatNumber(value, language)} ${isArabic(language) ? 'د.إ' : 'AED'}`
}

/** Money exactly as the generated letters print it (`f"{amount} درهم"`), so the
 *  on-screen paper and the DOCX cannot disagree. Latin digits, Arabic word. */
export function formatLetterAed(value: number): string {
  return `${value} درهم`
}

// ── Fine money (fils) ───────────────────────────────────────────────────────
// Fine amounts are exact integer fils (1/100 AED) so a fractional fine (e.g.
// AED 349.50) is never rounded away. Every other cost on the module (accident
// damage, maintenance/renewal cost) stays whole AED via `formatAed`/
// `formatLetterAed` above — only fines carry fractions. Fine money is always
// rendered in Latin digits in both languages (isolated from the surrounding
// Arabic run), matching the signed-off mockup and `core/vehicle_letters.py`.

const FILS_GROUPED_WHOLE_FMT = new Intl.NumberFormat('en-AE', {
  numberingSystem: 'latn',
  useGrouping: true,
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
})
const FILS_GROUPED_FRAC_FMT = new Intl.NumberFormat('en-AE', {
  numberingSystem: 'latn',
  useGrouping: true,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})
const FILS_PLAIN_WHOLE_FMT = new Intl.NumberFormat('en-AE', {
  numberingSystem: 'latn',
  useGrouping: false,
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
})
const FILS_PLAIN_FRAC_FMT = new Intl.NumberFormat('en-AE', {
  numberingSystem: 'latn',
  useGrouping: false,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

/** Fils → its exact display string: whole amounts print without cents,
 *  fractional amounts print exactly two digits. Never rounded, never
 *  truncated — the two Intl formatters only ever render a value already
 *  split into whole AED and whole cents. */
export function formatFilsNumber(fils: number, opts: { grouping?: boolean } = {}): string {
  const grouping = opts.grouping !== false
  const whole = fils % 100 === 0
  const value = fils / 100
  const fmt = grouping
    ? whole
      ? FILS_GROUPED_WHOLE_FMT
      : FILS_GROUPED_FRAC_FMT
    : whole
      ? FILS_PLAIN_WHOLE_FMT
      : FILS_PLAIN_FRAC_FMT
  return fmt.format(value)
}

/** A fine amount for on-screen display: the currency word after the amount in
 *  both languages, mirroring `formatAed` — but exact-fils and Latin-digit. */
export function formatFilsAed(fils: number, language: string): string {
  return `${formatFilsNumber(fils)} ${isArabic(language) ? 'د.إ' : 'AED'}`
}

/** A fine amount exactly as the generated letters print it (`349 درهم` /
 *  `349.50 درهم`), matching `core/vehicle_letters._format_letter_amount`. */
export function formatLetterFilsAed(fils: number): string {
  return `${formatFilsNumber(fils, { grouping: false })} درهم`
}

/** The fils amount as plain (ungrouped) editable text — what an amount text
 *  input shows for its current/default value. */
export function filsToEditableText(fils: number): string {
  return formatFilsNumber(fils, { grouping: false })
}

// U+066B (Arabic decimal separator) and U+060C (Arabic comma), either of
// which an Arabic keyboard may emit for a typed decimal point.
const ARABIC_DECIMAL_SEPARATORS = /[\u066B\u060C]/g

/**
 * Strict fine-amount parser: plain digits with zero to two decimal places,
 * no sign, no grouping, no exponent, in the domain's 1–9,999,999.99 AED
 * range. `null` for anything else — including zero, a sub-dirham amount, or
 * excess precision — so the caller marks the field invalid instead of
 * sending junk. Arabic-Indic/Extended-Arabic digits and the Arabic decimal
 * separator normalize first, so an amount typed on an Arabic keypad parses
 * identically to one typed in English. Computed by splitting the
 * whole/fraction strings — never `parseFloat() * 100`, which is not exact
 * for money.
 */
export function parseAmountToFils(raw: string): number | null {
  const sanitized = normalizeDigits(raw).replace(ARABIC_DECIMAL_SEPARATORS, '.').trim()
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(sanitized)
  if (!match) return null
  const whole = Number(match[1])
  if (whole < 1 || whole > 9_999_999) return null
  const fraction = (match[2] ?? '').padEnd(2, '0')
  return whole * 100 + Number(fraction)
}

/** ISO date (or timestamp) → `yyyy-mm-dd`, the mono form every table uses. */
export function formatIsoDate(iso: string | null | undefined): string {
  return iso ? iso.slice(0, 10) : EMPTY_VALUE
}

/** `yyyy-mm-dd` → `dd/mm/yyyy`, the form the letters print. */
export function formatLetterDate(iso: string | null | undefined): string {
  if (!iso) return EMPTY_VALUE
  const [year, month, day] = iso.slice(0, 10).split('-')
  if (!year || !month || !day) return EMPTY_VALUE
  return `${day}/${month}/${year}`
}

/** `yyyy-mm-dd` + `HH:MM` → one mono run. Both halves are optional. */
export function formatDateTime(
  iso: string | null | undefined,
  time: string | null | undefined,
): string {
  const date = formatIsoDate(iso)
  const clock = time?.slice(0, 5)
  return clock ? `${date} ${clock}` : date
}

/**
 * Today as `yyyy-mm-dd` in the operator's own timezone. `toISOString()` alone
 * would answer with yesterday's date every day before 04:00 in Dubai, which
 * would date a fine or an accident report to the wrong day.
 */
export function todayIso(): string {
  const now = new Date()
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}

/** Current local wall-clock as `HH:MM`, the accident-time default. */
export function nowTime(): string {
  const now = new Date()
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

/** Format a local Date as `YYYY-MM-DDTHH:MM` for `<input type="datetime-local">`. */
export function toLocalDateTimeInput(date: Date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${d}T${hh}:${mm}`
}

/** Convert an API UTC ISO timestamp into local `YYYY-MM-DDTHH:MM` for editing or comparison. */
export function isoToLocalDateTimeInput(iso: string | null | undefined): string {
  if (!iso) return ''
  const ms = parseUtcMs(iso)
  if (!Number.isFinite(ms)) return ''
  return toLocalDateTimeInput(new Date(ms))
}

/** Parse a `datetime-local` value (`YYYY-MM-DDTHH:MM`) in local time into an explicit UTC ISO string. */
export function localDateTimeInputToIso(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] ? Number(match[6]) : 0
  const local = new Date(year, month - 1, day, hour, minute, second, 0)
  if (
    Number.isNaN(local.getTime()) ||
    local.getFullYear() !== year ||
    local.getMonth() !== month - 1 ||
    local.getDate() !== day ||
    local.getHours() !== hour ||
    local.getMinutes() !== minute
  ) {
    return null
  }
  return local.toISOString()
}

/** Let the row enlarge the preview target without taking over links, actions or copying. */
export function previewMovementRow(event: React.MouseEvent<HTMLElement>): void {
  if (event.defaultPrevented || window.getSelection()?.isCollapsed === false) return
  if (event.target instanceof Element && event.target.closest('a, button')) return
  event.currentTarget.querySelector<HTMLButtonElement>('[data-movement-preview]')?.click()
}

/** Localized timestamp display in Western digits (`numberingSystem: 'latn'`) for movements. */
export function formatMovementDateTime(iso: string | null | undefined, language: string): string {
  if (!iso) return EMPTY_VALUE
  const ms = parseUtcMs(iso)
  if (!Number.isFinite(ms)) return EMPTY_VALUE
  const locale = isArabic(language) ? 'ar-AE' : 'en-GB'
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    numberingSystem: 'latn',
  }).format(new Date(ms))
}

/** Parse an integer odometer reading, normalizing Arabic-Indic digits. */
export function parseOdometerKm(raw: string): number | null {
  const sanitized = normalizeDigits(raw).replace(/[\s,\u066c]/g, '').trim()
  if (!/^\d{1,7}$/.test(sanitized)) return null
  const parsed = Number(sanitized)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 9_999_999) return null
  return parsed
}

/** `yyyy-mm-dd` shifted by whole days (UTC arithmetic on a date-only value). */
export function addDaysIso(iso: string, days: number): string {
  const parsed = parseIso(iso)
  if (!parsed) return iso
  parsed.setUTCDate(parsed.getUTCDate() + days)
  return parsed.toISOString().slice(0, 10)
}

/**
 * The expiry a one-year license window ends on: start + 1 year − 1 day, which
 * is how the traffic department prints it (01/09/2026 → 31/08/2027).
 */
export function licenseWindowEnd(startIso: string): string {
  const parsed = parseIso(startIso)
  if (!parsed) return ''
  parsed.setUTCFullYear(parsed.getUTCFullYear() + 1)
  parsed.setUTCDate(parsed.getUTCDate() - 1)
  return parsed.toISOString().slice(0, 10)
}

function parseIso(iso: string): Date | null {
  const [year, month, day] = iso.slice(0, 10).split('-').map(Number)
  if (!year || !month || !day) return null
  return new Date(Date.UTC(year, month - 1, day))
}

// ── Plates ──────────────────────────────────────────────────────────────────

/** The plate as the paperwork writes it: `14 \ 58216`, or the bare number when
 *  the vehicle carries no category code. */
export function plateLabel(vehicle: {
  plate_code?: string | null
  plate_number: string
}): string {
  const code = vehicle.plate_code?.trim()
  return code ? `${code} \\ ${vehicle.plate_number}` : vehicle.plate_number
}

/**
 * One typed plate → the two API fields. Accepts `58216`, `14 \ 58216`,
 * `14/58216` and `14-58216`, in either digit set. `null` when it is not a
 * plate, so the form can mark the field invalid instead of sending junk.
 */
export function parsePlate(
  input: string,
): { plate_code: string | null; plate_number: string } | null {
  const match = /^(?:(\d{1,3})\s*[\\/-]\s*)?(\d{1,6})$/.exec(
    normalizeDigits(input).replace(/\s+/g, ' ').trim(),
  )
  if (!match) return null
  return { plate_code: match[1] ?? null, plate_number: match[2] }
}

const PLATE_SEPARATORS = /[\s\\/\-_،,]+/g

function stripLeadingZeros(value: string): string {
  return value.replace(/^0+(?=\d)/, '')
}

function plateTokenMatches(candidate: string, query: string): 'exact' | 'prefix' | 'contains' | null {
  if (!candidate || !query) return null
  const cRaw = candidate.toLowerCase()
  const qRaw = query.toLowerCase()
  const cNoZero = stripLeadingZeros(cRaw)
  const qNoZero = stripLeadingZeros(qRaw)
  if (cRaw === qRaw || cNoZero === qNoZero) return 'exact'
  if (cRaw.startsWith(qRaw) || cNoZero.startsWith(qNoZero)) return 'prefix'
  if (cRaw.includes(qRaw) || cNoZero.includes(qNoZero)) return 'contains'
  return null
}

/**
 * Plate-first fleet matcher for the quick check-out/return counter.
 *
 * Accepts:
 * - Arabic-Indic (`٠-٩`) and Persian/Extended Arabic-Indic (`۰-۹`) digits
 * - bare plate numbers (`58216`, `421`)
 * - full code + number with separators (`14 \ 58216`, `14/58216`, `14-58216`, `14 58216`)
 * - full code + number without separators (`1458216`, `5421`, `0500421`)
 * - leading zeroes in code or number (`05 / 00421` matched by `5/421`, `0421`, `421`)
 * - duplicate bare plate numbers across different codes/types/sites (all returned)
 * - vehicle type / site / active custodian text when non-digit letters are typed
 */
export function matchFleetVehiclesByPlate(
  vehicles: readonly VehicleListItem[],
  rawQuery: string,
  sitesById?: ReadonlyMap<number, VehicleSiteRead>,
): VehicleListItem[] {
  const normalized = normalizeDigits(rawQuery).replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[–—−|／＼⁄]/g, '/').trim()
  if (!normalized) return []

  const lower = normalized.toLowerCase()
  const tokens = normalized
    .split(PLATE_SEPARATORS)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
  const compact = normalized.replace(PLATE_SEPARATORS, '').toLowerCase()
  const compactNoZero = stripLeadingZeros(compact)
  const hasLetters = /[^\d\s\\/\-_،,.]/.test(normalized)

  const scored: { vehicle: VehicleListItem; score: number }[] = []

  for (const vehicle of vehicles) {
    const code = normalizeDigits(vehicle.plate_code ?? '').trim().toLowerCase()
    const number = normalizeDigits(vehicle.plate_number).trim().toLowerCase()
    const codeNoZero = stripLeadingZeros(code)
    const numberNoZero = stripLeadingZeros(number)
    const labelCompact = normalizeDigits(vehicle.plate_label || plateLabel(vehicle))
      .replace(PLATE_SEPARATORS, '')
      .toLowerCase()

    const compactForms = Array.from(
      new Set(
        [
          `${code}${number}`,
          `${codeNoZero}${number}`,
          `${code}${numberNoZero}`,
          `${codeNoZero}${numberNoZero}`,
          labelCompact,
        ].filter(Boolean),
      ),
    )

    let bestScore = 0

    // 1. Two-part code + number query (with separator, e.g. `14/58216`, `05 421`, `14 582`)
    if (tokens.length === 2) {
      const [first, second] = tokens
      const codeExact = Boolean(code) && (code === first || codeNoZero === stripLeadingZeros(first))
      const numMatch = plateTokenMatches(number, second)
      if (codeExact && numMatch === 'exact') {
        bestScore = Math.max(bestScore, 100)
      } else if (codeExact && numMatch === 'prefix') {
        bestScore = Math.max(bestScore, 78)
      } else if (codeExact && numMatch === 'contains') {
        bestScore = Math.max(bestScore, 55)
      }

      // Tolerate RTL reversed input (`58216 14`) when code and number are distinct.
      if (bestScore === 0 && code) {
        const revCodeExact = code === second || codeNoZero === stripLeadingZeros(second)
        const revNumMatch = plateTokenMatches(number, first)
        if (revCodeExact && revNumMatch === 'exact') {
          bestScore = Math.max(bestScore, 85)
        } else if (revCodeExact && revNumMatch === 'prefix') {
          bestScore = Math.max(bestScore, 65)
        }
      }
    }

    // 2. Single-token / compact queries (bare plate number or concatenated code+number)
    if (tokens.length <= 1 && compact) {
      // Exact full concatenated code+number (only counts as full when vehicle actually has a code)
      if (code && compactForms.some((form) => form === compact || stripLeadingZeros(form) === compactNoZero)) {
        bestScore = Math.max(bestScore, 100)
      }

      // Bare plate number match (exact / prefix / contains, leading-zero tolerant)
      const numMatch = plateTokenMatches(number, compact)
      if (numMatch === 'exact') {
        bestScore = Math.max(bestScore, 90)
      } else if (numMatch === 'prefix') {
        bestScore = Math.max(bestScore, 62)
      } else if (numMatch === 'contains') {
        bestScore = Math.max(bestScore, 45)
      }

      // Exact plate code match (e.g. searching `14` finds vehicles with code `14`)
      if (code && (code === compact || codeNoZero === compactNoZero)) {
        bestScore = Math.max(bestScore, 48)
      }

      // Concatenated prefix/substring (e.g. `14582` -> `14 \ 58216`)
      if (code && compact.length >= 2) {
        if (compactForms.some((form) => form.startsWith(compact) || stripLeadingZeros(form).startsWith(compactNoZero))) {
          bestScore = Math.max(bestScore, 60)
        } else if (compactForms.some((form) => form.includes(compact))) {
          bestScore = Math.max(bestScore, 30)
        }
      }
    }

    // 3. Secondary text search (vehicle type, site, active custodian) when non-digit letters are typed
    if (bestScore === 0 && hasLetters) {
      const site = sitesById?.get(vehicle.site_id)
      const haystack = [
        vehicle.type_en,
        vehicle.type_ar,
        vehicle.class_en,
        vehicle.class_ar,
        site?.name_en,
        site?.name_ar,
        vehicle.active_movement_employee_id,
        vehicle.active_movement_employee_name_en,
        vehicle.active_movement_employee_name_ar,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      if (haystack.includes(lower)) {
        bestScore = 15
      }
    }

    if (bestScore > 0) {
      scored.push({ vehicle, score: bestScore })
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const numCmp = a.vehicle.plate_number.localeCompare(b.vehicle.plate_number, 'en', {
      numeric: true,
    })
    if (numCmp !== 0) return numCmp
    const codeCmp = (a.vehicle.plate_code ?? '').localeCompare(b.vehicle.plate_code ?? '', 'en', {
      numeric: true,
    })
    if (codeCmp !== 0) return codeCmp
    return a.vehicle.id - b.vehicle.id
  })

  return scored.map((entry) => entry.vehicle)
}

// ── Fixed option lists ──────────────────────────────────────────────────────

interface VehicleClassCatalog {
  readonly presets: ReadonlyArray<{ ar: string; en: string }>
  readonly aliases: {
    readonly ar: Readonly<Record<string, string>>
    readonly en: Readonly<Record<string, string>>
  }
}

const classCatalog: VehicleClassCatalog = vehicleClassCatalog

/** The fleet's seven vehicle classes, stored as the `class_ar`/`class_en` pair.
 *  The backend importer consumes this same catalog so preset wording cannot drift. */
export const VEHICLE_CLASSES: ReadonlyArray<{ ar: string; en: string }> = classCatalog.presets

/** Confident exact legacy spellings keyed to their canonical preset names. */
export const VEHICLE_CLASS_ALIASES = classCatalog.aliases

export const MAINTENANCE_TYPES: readonly MaintenanceType[] = [
  'service',
  'repair',
  'tires',
  'other',
]

/** `accept` for the image-only kinds (`photo`, `gallery`, `accident`) and for
 *  the kinds that also take a PDF (`license`, `receipt`). Both mirror
 *  `vehicle_service._ALLOWED_EXTENSIONS`, so the picker cannot offer a file the
 *  API will reject. */
export const IMAGE_ACCEPT = '.png,.jpg,.jpeg,.webp'
export const MAX_DAMAGE_PHOTO_BYTES = 20 * 1024 * 1024
export const DOCUMENT_ACCEPT = '.pdf,.png,.jpg,.jpeg,.webp'

/** A fine receipt — PDF/PNG/JPEG only, no WebP. Narrower than
 *  `DOCUMENT_ACCEPT`: `vehicle_service._validate_fine_receipt` enforces this
 *  same set server-side (10 MiB cap), distinct from the generic 25 MiB/WebP
 *  receipt policy `VehicleMaintenance` still uses. */
export const FINE_RECEIPT_ACCEPT = '.pdf,.png,.jpg,.jpeg'

// ── Files ───────────────────────────────────────────────────────────────────

export function fileLabel(file: VehicleFileRead, language: string): string {
  return localized(file.label_ar, file.label_en, language) || file.original_name
}

// ── Server state ────────────────────────────────────────────────────────────

/** Every query the module reads. Mutations invalidate through
 *  `invalidateVehicleQueries` so no surface is left stale. */
export const VEHICLE_QUERY_KEYS = {
  summary: ['vehicles-summary'] as const,
  list: ['vehicles'] as const,
  detail: (vehicleId: number) => ['vehicle', vehicleId] as const,
  maintenanceRequests: (vehicleId: number) => ['vehicle-maintenance-requests', vehicleId] as const,
  photoLibrary: ['vehicle-photo-library'] as const,
  sites: ['vehicle-sites'] as const,
  fines: ['vehicle-fines'] as const,
  accidents: ['vehicle-accidents'] as const,
  maintenance: (month?: string) => month ? ['vehicle-maintenance', month] as const : ['vehicle-maintenance'] as const,
  odometer: (month?: string) => month ? ['vehicle-odometer', month] as const : ['vehicle-odometer'] as const,
  movements: (params?: Record<string, unknown>) =>
    params ? (['vehicle-movements', params] as const) : (['vehicle-movements'] as const),
  movement: (movementId: number) => ['vehicle-movement', movementId] as const,
}

export type VehicleRegister = 'fines' | 'accidents' | 'maintenance' | 'sites' | 'odometer' | 'movements'

/**
 * The invalidation fan-out every vehicle mutation performs: the hub summary,
 * the fleet ledger, the touched vehicle file, and each register the change is
 * visible in.
 */
export function invalidateVehicleQueries(
  queryClient: QueryClient,
  options: { vehicleId?: number | null; registers?: readonly VehicleRegister[] } = {},
): void {
  void queryClient.invalidateQueries({ queryKey: VEHICLE_QUERY_KEYS.summary })
  void queryClient.invalidateQueries({ queryKey: VEHICLE_QUERY_KEYS.list })
  void queryClient.invalidateQueries({ queryKey: VEHICLE_QUERY_KEYS.photoLibrary })
  if (options.vehicleId != null) {
    void queryClient.invalidateQueries({ queryKey: VEHICLE_QUERY_KEYS.detail(options.vehicleId) })
    void queryClient.invalidateQueries({ queryKey: VEHICLE_QUERY_KEYS.maintenanceRequests(options.vehicleId) })
  }
  for (const register of options.registers ?? []) {
    const key = VEHICLE_QUERY_KEYS[register]
    void queryClient.invalidateQueries({ queryKey: typeof key === 'function' ? key() : key })
  }
  if (options.registers?.includes('maintenance')) {
    void queryClient.invalidateQueries({ queryKey: VEHICLE_QUERY_KEYS.odometer() })
  }
  if (options.registers?.includes('movements')) {
    void queryClient.invalidateQueries({ queryKey: ['vehicle-movement'] })
  }
}

/** Server error codes that have their own translated sentence. Everything else
 *  falls through to the API's own message. */
const ERROR_MESSAGE_KEYS: Record<string, string> = {
  SITE_HAS_VEHICLES: 'vehicles.siteHasVehicles',
  MAINTENANCE_CONTRACTOR_MISSING: 'vehicles.maintenanceContractorRequired',
  MAINTENANCE_REQUEST_NOT_OPEN: 'vehicles.maintenanceRequestNotOpen',
  ODOMETER_CLOSING_BELOW_OPENING: 'vehicles.odometerClosingBelowOpening',
  ODOMETER_CLOSING_ABOVE_NEXT: 'vehicles.odometerClosingAboveNext',
  ODOMETER_NO_VEHICLES: 'vehicles.selectAtLeastOneVehicle',
  VEHICLE_FILE_IN_USE: 'vehicles.vehicleFileInUse',
  VEHICLE_FILE_KIND_MISMATCH: 'vehicles.photoLibrary.errors.invalid',
  VEHICLE_PHOTO_INVALID: 'vehicles.photoLibrary.errors.invalid',
  VEHICLE_PHOTO_EMPTY: 'vehicles.photoLibrary.errors.invalid',
  VEHICLE_PHOTO_UNSUPPORTED_FORMAT: 'vehicles.photoLibrary.errors.invalid',
  VEHICLE_PHOTO_TOO_LARGE: 'vehicles.photoLibrary.errors.tooLarge',
  VEHICLE_PHOTO_DIMENSIONS_TOO_LARGE: 'vehicles.photoLibrary.errors.dimensionsTooLarge',
  VEHICLE_PHOTO_ANIMATED: 'vehicles.photoLibrary.errors.animated',
  VEHICLE_PHOTO_LABEL_REQUIRED: 'vehicles.photoLibrary.errors.labelRequired',
  VEHICLE_PHOTO_LABEL_TOO_LONG: 'vehicles.photoLibrary.errors.labelTooLong',
  VEHICLE_PHOTO_IN_USE: 'vehicles.photoLibrary.errors.inUse',
  VEHICLE_PHOTO_NOT_FOUND: 'vehicles.photoLibrary.selectionUnavailable',
  VEHICLE_PHOTO_INVALID_PATH: 'vehicles.photoLibrary.selectionUnavailable',
  VEHICLE_PHOTO_MISSING: 'vehicles.photoLibrary.selectionUnavailable',
  VEHICLE_PHOTO_SOURCE_MISSING: 'vehicles.photoLibrary.selectionUnavailable',
  VEHICLE_PHOTO_VARIANT_NOT_FOUND: 'vehicles.photoLibrary.selectionUnavailable',
  EVG_PREVIEW_JOB_NOT_FOUND: 'vehicles.evg.jobExpired',
  EVG_BUSY: 'vehicles.evg.busy',
  EVG_UNAVAILABLE: 'vehicles.evg.error',
  VEHICLE_FINE_VERSION_CONFLICT: 'vehicles.fines.errors.versionConflict',
  VEHICLE_FINE_ARCHIVED: 'vehicles.fines.errors.archived',
  VEHICLE_FINE_ALREADY_PAID: 'vehicles.fines.errors.alreadyPaid',
  VEHICLE_FINE_INVALID_TRANSITION: 'vehicles.fines.errors.invalidTransition',
  VEHICLE_FINE_RECEIPT_REQUIRES_PAID: 'vehicles.fines.errors.receiptRequiresPaid',
  VEHICLE_FINE_RECEIPT_ALREADY_ATTACHED: 'vehicles.fines.errors.receiptAlreadyAttached',
  VEHICLE_FINE_ARCHIVE_STATE_MISMATCH: 'vehicles.fines.errors.archiveStateMismatch',
  VEHICLE_FINE_RECEIPT_EMPTY: 'vehicles.fines.errors.receiptBadFormat',
  VEHICLE_FINE_RECEIPT_TOO_LARGE: 'vehicles.fines.errors.receiptTooLarge',
  VEHICLE_FINE_RECEIPT_BAD_FORMAT: 'vehicles.fines.errors.receiptBadFormat',
  VEHICLE_FINE_REQUIRED_FIELD: 'vehicles.fines.errors.requiredField',
  VEHICLE_FINE_NOT_FOUND: 'vehicles.fines.errors.notFound',
  VEHICLE_ARCHIVED: 'vehicles.movements.errors.vehicleArchived',
  VEHICLE_CHECKED_OUT: 'vehicles.movements.errors.cannotArchiveOut',
  VEHICLE_ALREADY_CHECKED_OUT: 'vehicles.movements.errors.alreadyOut',
  VEHICLE_MOVEMENT_ALREADY_RETURNED: 'vehicles.movements.errors.alreadyReturned',
  VEHICLE_MOVEMENT_NOT_FOUND: 'vehicles.movements.errors.notFound',
  VEHICLE_MOVEMENT_TIME_OVERLAP: 'vehicles.movements.errors.timeOverlap',
  VEHICLE_MOVEMENT_RETURN_BEFORE_CHECKOUT: 'vehicles.movements.errors.returnBeforeCheckout',
  VEHICLE_MOVEMENT_ODOMETER_REGRESSION: 'vehicles.movements.errors.odometerRegression',
  VEHICLE_MOVEMENT_FUTURE_TIMESTAMP: 'vehicles.movements.errors.futureTimestamp',
  VEHICLE_MOVEMENT_INVALID_TIMESTAMP: 'vehicles.movements.errors.invalidTimestamp',
  VEHICLE_MOVEMENT_CONFLICT: 'vehicles.movements.errors.conflict',
  VEHICLE_MOVEMENT_NOT_RETURNED: 'vehicles.movements.errors.notReturned',
  VEHICLE_MOVEMENT_NOT_DAMAGED: 'vehicles.movements.errors.notDamaged',
  VEHICLE_MOVEMENT_VEHICLE_MISMATCH: 'vehicles.movements.errors.vehicleMismatch',
  VEHICLE_MOVEMENT_ACCIDENT_EXISTS: 'vehicles.movements.errors.accidentExists',
  VEHICLE_MOVEMENT_PHOTO_LIMIT: 'vehicles.movements.errors.photoLimit',
  VEHICLE_FILE_BAD_EXTENSION: 'vehicles.certificateErrors.invalid',
  VEHICLE_FILE_MEDIA_MISMATCH: 'vehicles.certificateErrors.invalid',
  VEHICLE_FILE_EMPTY: 'vehicles.certificateErrors.invalid',
  VEHICLE_FILE_TOO_LARGE: 'vehicles.certificateErrors.tooLarge',
  EMPLOYEE_NOT_FOUND: 'vehicles.movements.errors.employeeNotFound',
}

/**
 * Build an editable, factual description for an accident report started from a
 * damaged vehicle return. Explicitly frames the return timestamp as when damage
 * was observed — never asserting driver fault, incident location, or true
 * incident time.
 */
export function buildMovementAccidentDescription(
  movement: Pick<
    import('@/lib/api').VehicleMovementRead,
    | 'checked_out_at'
    | 'returned_at'
    | 'checkout_odometer_km'
    | 'return_odometer_km'
    | 'distance_km'
    | 'damage_zones'
    | 'return_notes'
  >,
  t: (key: string, options?: Record<string, unknown>) => string,
  language: string,
): string {
  const lines: string[] = []
  const observedAt = movement.returned_at
    ? formatMovementDateTime(movement.returned_at, language)
    : EMPTY_VALUE
  lines.push(t('vehicles.movements.accidentDraft.observedLine', { time: observedAt }))

  const zones = (movement.damage_zones ?? []).map((zone) =>
    t(`vehicles.movements.zones.${zone}`),
  )
  if (zones.length > 0) {
    const separator = isArabic(language) ? '، ' : ', '
    lines.push(
      t('vehicles.movements.accidentDraft.zonesLine', {
        zones: zones.join(separator),
      }),
    )
  }

  const note = movement.return_notes?.trim()
  if (note) {
    lines.push(t('vehicles.movements.accidentDraft.returnNoteLine', { note }))
  }

  const checkoutAt = formatMovementDateTime(movement.checked_out_at, language)
  const startKm = formatCount(movement.checkout_odometer_km)
  const endKm =
    movement.return_odometer_km != null ? formatCount(movement.return_odometer_km) : EMPTY_VALUE
  const distanceKm =
    movement.distance_km != null ? formatCount(movement.distance_km) : null
  lines.push(
    distanceKm != null
      ? t('vehicles.movements.accidentDraft.tripLineWithDistance', {
          checkoutAt,
          startKm,
          endKm,
          distanceKm,
        })
      : t('vehicles.movements.accidentDraft.tripLine', {
          checkoutAt,
          startKm,
          endKm,
        }),
  )

  return lines.join('\n')
}

export function vehicleErrorMessage(err: unknown): string {
  return apiErrorMessage(err, (code) => Object.hasOwn(ERROR_MESSAGE_KEYS, code) ? ERROR_MESSAGE_KEYS[code] : null)
}


export interface QueuedDamagePhoto {
  localId: string
  file: File
  previewUrl: string | null
  status: 'queued' | 'uploading' | 'failed'
  error: string | null
}

let nextLocalDamagePhotoId = 1

export function createQueuedDamagePhoto(file: File): QueuedDamagePhoto {
  let previewUrl: string | null = null
  if (
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function' &&
    file.type.startsWith('image/')
  ) {
    try {
      previewUrl = URL.createObjectURL(file)
    } catch {
      previewUrl = null
    }
  }
  return {
    localId: `damage-photo-${nextLocalDamagePhotoId++}`,
    file,
    previewUrl,
    status: 'queued',
    error: null,
  }
}

export function revokeQueuedPhotoUrl(item: Pick<QueuedDamagePhoto, 'previewUrl'>): void {
  if (
    item.previewUrl &&
    typeof URL !== 'undefined' &&
    typeof URL.revokeObjectURL === 'function'
  ) {
    try {
      URL.revokeObjectURL(item.previewUrl)
    } catch {
      // ignore cleanup failures
    }
  }
}
