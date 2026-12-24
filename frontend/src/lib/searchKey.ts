/** Match everyday Arabic input without asking people to type hamza, vowel marks or tatweel. */
export function searchKey(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[\p{M}ـ]/gu, '')
    .replaceAll('ٱ', 'ا').replaceAll('ة', 'ه').replaceAll('ى', 'ي').replace(/[_-]/g, ' ').trim()
}
