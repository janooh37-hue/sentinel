import type { ArmoryItemDetailRead, ArmoryPaperRead, ArmoryPersonCandidateRead, ArmoryPersonRead, ArmorySafeRead, ArmorySerialRead, ArmoryStockTotals } from '@/lib/api'

/** Synthetic Armory data shared by tests. */
export const safeOne: ArmorySafeRead = { id: 1, name: 'مستودع السلاح', work_site: 'Wathbah 1' }
export const safeTwo: ArmorySafeRead = { id: 2, name: 'Gate box', work_site: 'Wathbah 2' }

export const holder: ArmoryPersonRead = {
  employee_id: 'T-0001', name_en: 'Test Guard One', name_ar: 'حارس الاختبار الأول', position: 'Guard', position_ar: 'حارس', department: 'Security', is_former: false,
}
export const candidate: ArmoryPersonCandidateRead = { person: holder, course_round: null, licence_status: 'missing', licence_expires_on: null }

const noStock: ArmoryStockTotals = { in_safe: 0, available_qty: 0, unnumbered_qty: 0, handed_out: 0, in_repair: 0, lost: 0, expired_qty: 0 }
const rifleRef = { id: 11, name: 'بندقية سلطان', kind: 'firearm', category: 'firearms', drawing: 'rifle' } as const
const roundsRef = { id: 12, name: 'Rounds', kind: 'ammunition', category: 'ammo', drawing: 'rounds' } as const

function rifleSerial(id: number, code: string): ArmorySerialRead {
  return { id, item: rifleRef, serial_code: code, safe: safeOne, state: 'in_safe', state_at: '2026-01-01T08:00:00Z', last_posting_id: 5, handing_id: null, holder: null }
}
export const rifle: ArmoryItemDetailRead = {
  ...rifleRef, totals: { ...noStock, in_safe: 2, available_qty: 2 }, stock: [{ ...noStock, safe: safeOne, in_safe: 2, available_qty: 2 }, { ...noStock, safe: safeTwo }],
  serials: [rifleSerial(101, 'SR-0101'), rifleSerial(102, 'SR-0102')], batches: [],
}
export const rounds: ArmoryItemDetailRead = {
  ...roundsRef, totals: { ...noStock, in_safe: 60, available_qty: 60 }, stock: [{ ...noStock, safe: safeOne, in_safe: 60, available_qty: 60 }], serials: [], batches: [],
}
export const cuffs: ArmoryItemDetailRead = {
  id: 13, name: 'Cuffs', kind: 'quantity', category: 'restraints', drawing: 'cuffs', totals: noStock, stock: [], serials: [], batches: [],
}

export const handing: ArmoryPaperRead = {
  id: 40, record_ref: 'HO-0040', kind: 'handing', state: 'out', safe: safeOne, person: holder, held_at: null,
  recorded_by: { user_id: 1, employee: { ...holder, employee_id: 'T-0009', name_en: 'Test Keeper', name_ar: 'خازن الاختبار' }, display_name: null },
  paper_date: '2026-01-05', stationery: 'protect', created_at: '2026-01-05T08:00:00Z', handing_id: null, source: null, reference: null, note: null, licence_status: 'missing', course_round: null, file: null,
  cancelled_at: null, cancelled_by: null, cancel_reason: null,
  lines: [
    { id: 71, item: rifleRef, qty: 1, remaining_qty: 1, not_returned_qty: null, serial_code: 'SR-0101', batch: null },
    { id: 72, item: rifleRef, qty: 1, remaining_qty: 1, not_returned_qty: null, serial_code: 'SR-0102', batch: null },
    { id: 73, item: roundsRef, qty: 30, remaining_qty: 30, not_returned_qty: null, serial_code: null, batch: null },
  ],
}
