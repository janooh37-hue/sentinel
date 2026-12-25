import { useTranslation } from 'react-i18next'

import type { ArmoryActorRead, ArmoryItemRead, ArmoryQualificationRead, ArmorySafeRead, ArmorySerialRead } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { searchKey } from '@/lib/searchKey'
import { normalizeDigits } from '@/lib/utils'

export type ArmorySerialState = NonNullable<ArmorySerialRead['state']>
export type ArmoryLicenceStatus = ArmoryQualificationRead['licence_status']

/** Translation key for a serial state; one status language on every surface (shared enum keys). */
export function serialStateKey(state: ArmorySerialState): string {
  return `assets.armory.serialState.${state}`
}

export function licenceStatusKey(status: ArmoryLicenceStatus): string {
  return `assets.armory.licenceStatus.${status}`
}

/** The recorded employee name, then the account's friendly name. */
export function actorName(actor: ArmoryActorRead | null, language: string): string | null {
  if (!actor) return null
  if (actor.employee) return pickEmployeeName(actor.employee, language)
  return actor.display_name?.trim() || null
}

/** Work site first: the keepers tell safes apart by where they stand. */
export function safeLabel(safe: ArmorySafeRead): string {
  return safe.work_site ? `${safe.work_site} · ${safe.name}` : safe.name
}

/** `YYYY-MM-DD` organization date of an instant. */
export function orgDateIso(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dubai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(iso))
}

export function orgToday(): string {
  return orgDateIso(new Date().toISOString())
}

/** The order stock is listed in, everywhere. */
export const ITEM_CATEGORIES = ['firearms', 'ammo', 'accessories', 'nonlethal', 'restraints', 'riot', 'comms'] as const satisfies readonly ArmoryItemRead['category'][]

/** A paper date is never later than today. */
export function validPaperDate(value: string, min = '0001-01-01'): boolean {
  return value >= min && value <= orgToday()
}

/** The server's licence rule on another date: a handing may be recorded a day later. */
export function licenceStatusOn(expiresOn: string | null, date: string): ArmoryLicenceStatus {
  if (!expiresOn) return 'missing'
  if (expiresOn < date) return 'expired'
  const days = (Date.parse(expiresOn) - Date.parse(date)) / 86_400_000
  return days <= 30 ? 'expiring' : 'valid'
}

/** Whole number typed by hand, `null` when it is not one. Blank counts as zero. */
export function wholeNumber(raw: string): number | null {
  const text = raw.trim()
  if (!text) return 0
  return /^\d{1,9}$/.test(text) ? Number(text) : null
}

/** `DD/MM/YYYY` for a date-only value (`YYYY-MM-DD`). */
export function displayDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-')
  return y && m && d ? `${d}/${m}/${y}` : isoDate
}

/** Locale helpers bound to the current UI language. */
export function useArmoryLocale() {
  const { t, i18n } = useTranslation()
  const language = i18n.language.startsWith('ar') ? 'ar' : 'en'
  return {
    t,
    isAr: language === 'ar',
    /** A person's name in the UI language. Safes and items have one name of their own. */
    name: (person: { name_en: string; name_ar?: string | null }): string => pickEmployeeName(person, language),
  }
}

/** A name or code as people type it: letter variants and Arabic digits match. */
export function nameKey(text: string): string {
  return searchKey(normalizeDigits(text))
}
