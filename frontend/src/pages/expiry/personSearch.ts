import { searchKey } from '@/lib/searchKey'

const plain = (text: string): string =>
  searchKey(text).replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x6f0)).replaceAll('ئ', 'ي').replaceAll('ؤ', 'و')

/** Finds a person by number or by either name, however the digits, accents or hamza were typed. */
export function matchesPerson(
  person: { employee_id: string; name_en: string; name_ar?: string | null },
  search: string,
): boolean {
  const wanted = plain(search)
  return [person.employee_id, person.name_en, person.name_ar ?? ''].some((value) => plain(value).includes(wanted))
}
