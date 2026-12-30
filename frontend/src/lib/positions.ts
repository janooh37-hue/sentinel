/** Positions offered when adding staff, and the order staff are listed in. */
import type { EmployeeLookupItem } from './api'

/** Offered before anyone holds them, highest first. */
const POSITIONS = [
  { ar: 'مدير المشروع', en: 'Project Manager' },
  { ar: 'مدير فرع', en: 'Branch Manager' },
  { ar: 'رئيس قسم النزيلات', en: 'Head of the Female Inmates Section' },
  { ar: 'مناوب عام', en: 'General Duty Officer' },
  { ar: 'مشرف', en: 'Supervisor' },
  { ar: 'مساعد مشرف', en: 'Assistant Supervisor' },
  { ar: 'حارس أمن', en: 'Security Guard' },
] as const

/** Highest first, in plain spelling: the Friday roster's order (`friday_duty_service._TITLE_ORDER`). */
const RANKS = ['مدير المشروع', 'مدير فرع', 'رئيس قسم', 'مناوب عام', 'مشرف', 'مساعد مشرف', 'حارس امن']

type Titled = Pick<EmployeeLookupItem, 'position' | 'position_ar'>

const plain = (title: string | null | undefined): string =>
  (title ?? '').replace(/[أإآ]/g, 'ا').trim().replace(/\s+/g, ' ').toLowerCase()

function known(person: Titled): (typeof POSITIONS)[number] | undefined {
  const title = plain(person.position_ar) || plain(person.position)
  return POSITIONS.find(({ ar, en }) => plain(ar) === title || plain(en) === title)
}

/** The English name of a known Arabic position, or `''`. */
export function englishPosition(arabic: string): string {
  return POSITIONS.find(({ ar }) => plain(ar) === plain(arabic))?.en ?? ''
}

/** Known positions, then others in use, without a second spelling of the same one. */
export function positionOptions(roster: readonly Titled[], language: 'ar' | 'en'): string[] {
  const options = new Map<string, string>()
  const inUse = roster.map((person) => (language === 'ar' ? person.position_ar : person.position)?.trim() ?? '')
  for (const title of [...POSITIONS.map((position) => position[language]), ...inUse]) {
    const key = plain(title)
    if (key && !options.has(key)) options.set(key, title)
  }
  return [...options.values()]
}

/** 0 is highest; a position outside the order comes after it, and none at all comes last. */
function rank(person: Titled): number {
  const title = known(person)?.ar ?? person.position_ar ?? person.position
  // "مشرفة" ranks with "مشرف", and someone acting in a position with its holders.
  const base = plain(title).replace(/ة(?=\s|$)/g, '').replace(/^قائم باعمال /, '')
  if (!base) return RANKS.length + 1
  const at = RANKS.findIndex((listed) => base === listed || base.startsWith(`${listed} `))
  return at < 0 ? RANKS.length : at
}

/** Staff under their saved position, highest first. Key `''` holds those without one. */
export function groupByPosition<T extends Titled>(people: Iterable<T>, language: string): Map<string, T[]> {
  const groups = new Map<string, { title: string; people: T[] }>()
  const ranked = [...people].map((person) => ({ person, at: rank(person) })).sort((a, b) => a.at - b.at)
  for (const { person } of ranked) {
    const [saved, other] = language === 'ar' ? [person.position_ar, person.position] : [person.position, person.position_ar]
    // The standard name only stands in for a missing one.
    const title = saved?.trim() || known(person)?.[language === 'ar' ? 'ar' : 'en'] || other?.trim() || ''
    const group = groups.get(plain(title))
    if (group) group.people.push(person)
    else groups.set(plain(title), { title, people: [person] })
  }
  return new Map([...groups.values()].map((group) => [group.title, group.people]))
}
