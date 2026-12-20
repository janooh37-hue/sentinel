const zone = 'Asia/Dubai'
const en = 'en-GB-u-nu-latn'
const ar = 'ar-AE-u-nu-latn'
const dateOptions: Intl.DateTimeFormatOptions = { dateStyle: 'short', timeZone: zone, calendar: 'gregory' }
const timeOptions: Intl.DateTimeFormatOptions = { timeStyle: 'short', timeZone: zone, hourCycle: 'h23' }
const dateEn = new Intl.DateTimeFormat(en, dateOptions)
const dateAr = new Intl.DateTimeFormat(ar, dateOptions)
const timeEn = new Intl.DateTimeFormat(en, timeOptions)
const timeAr = new Intl.DateTimeFormat(ar, timeOptions)

export function chatDate(value: string | number, arabic = false) {
  return (arabic ? dateAr : dateEn).format(new Date(value))
}

export function chatTime(value: string, arabic: boolean) {
  return (arabic ? timeAr : timeEn).format(new Date(value))
}

export function displayName(person: { name: string; name_ar: string | null }, arabic: boolean) {
  return (arabic ? person.name_ar : person.name) || person.name
}

export function initials(name: string) {
  return name.trim().split(/\s+/, 2).map(part => Array.from(part)[0]).join('')
}
