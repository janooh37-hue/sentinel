/**
 * Whose paper a browser print carries: the letter of the employee number
 * decides. `T` staff print on PROTECT paper, `G` staff on GSSG paper. A print
 * about nobody, or about several people, has no letter to follow and stays on
 * PROTECT. Backend mirror: `backend/app/core/stationery.py`.
 */

export interface Stationery {
  id: 'gssg' | 'protect'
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

export function stationeryFor(employeeId: string | null | undefined): Stationery {
  // A number written without a letter is a G number.
  return /^(G|\d+$)/i.test(employeeId?.trim() ?? '') ? GSSG : PROTECT
}
