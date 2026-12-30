/** Match everyday Arabic input without asking people to type hamza, vowel marks, tatweel or Latin digits. */
export function searchKey(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[\p{M}ـ]/gu, '')
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replaceAll('ٱ', 'ا').replaceAll('ة', 'ه').replaceAll('ى', 'ي').replace(/[_-]/g, ' ').trim()
}
