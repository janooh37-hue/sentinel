import type { ArmorySerialMovementCreate, ArmorySerialRead } from '@/lib/api'

export type SerialAction = ArmorySerialMovementCreate['action']
export const SERIAL_ACTIONS: Record<NonNullable<ArmorySerialRead['state']>, readonly SerialAction[]> = {
  in_safe: ['transfer', 'send_repair', 'mark_lost', 'write_off'],
  in_repair: ['return_repair', 'mark_lost', 'write_off'],
  lost: ['return_repair', 'write_off'],
  missing: ['return_repair', 'mark_lost', 'write_off'],
  written_off: ['return_repair'],
  signed_out: [],
  in_custody: [],
}

export function canMoveSerial(serial: ArmorySerialRead): boolean {
  return serial.state !== null && SERIAL_ACTIONS[serial.state].length > 0
}
