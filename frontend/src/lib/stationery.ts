/**
 * Whose paper a browser print carries. The order, mirrored from
 * `backend/app/core/stationery.py`: the completed move to PROTECT, the choice
 * made by hand for that print in Settings, then the letter of the employee
 * number (`G` is GSSG, `T` is PROTECT). A print about nobody, or about several
 * people, has no letter to follow and is PROTECT.
 */
import type { FormPapers } from '@/lib/api'

export type StationeryId = 'gssg' | 'protect'

/** Papers printed by the browser or as a workbook, listed in Settings beside the Word forms. */
export const PRINT_PAPERS = [
  'Monthly Time Sheet',
  'Activity Statement',
  'Attendance Statement',
  'Leave Report',
  'Armory Paper',
] as const
export type PrintPaper = (typeof PRINT_PAPERS)[number]

export interface Stationery {
  id: StationeryId
  /** Alt text, and the short name where a footer spells it out. */
  name: string
  company: string
  logo: { src: string; width: number; height: number }
  email: string
  website: string
  /** Printed only where the letterhead has them. */
  phone?: string
  fax?: string
}

const GSSG: Stationery = {
  id: 'gssg',
  name: 'GSSG',
  company: 'GLOBAL SECURITY SERVICES GROUP',
  logo: { src: '/brand/gssg-wordmark.png', width: 1440, height: 229 },
  email: 'info@gss-group.net',
  website: 'www.gss-group.net',
  phone: '+9712 6666898',
  fax: '+971 2 666 8980',
}

const PROTECT: Stationery = {
  id: 'protect',
  name: 'PROTECT',
  company: 'PROTECT SECURITY VITAL INSTALLATIONS',
  logo: { src: '/brand/protect-logo.png', width: 556, height: 726 },
  email: 'info@protectsecurity.ae',
  website: 'protectsecurity.ae',
}

export const STATIONERY: Record<StationeryId, Stationery> = { gssg: GSSG, protect: PROTECT }

export function stationeryFor(
  paper: string,
  employeeId: string | null | undefined,
  rules?: FormPapers,
): Stationery {
  if (rules?.protect_only) return PROTECT
  const chosen = rules?.forms?.[paper]
  if (chosen) return chosen === 'gssg' ? GSSG : PROTECT
  // A number written without a letter is a G number.
  return /^(G|\d+$)/i.test(employeeId?.trim() ?? '') ? GSSG : PROTECT
}
