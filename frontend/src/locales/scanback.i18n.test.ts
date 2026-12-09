import { describe, it, expect } from 'vitest'
import en from '@/locales/en.json'
import ar from '@/locales/ar.json'

type Rec = Record<string, unknown>
const get = (o: Rec, path: string): string =>
  path.split('.').reduce<unknown>((c, k) => (c as Rec)?.[k], o) as string

const KEYS = [
  'nav.scanBack',
  'nav.bell.scanBackTitle',
  'scanBack.title', 'scanBack.blurb', 'scanBack.empty',
  'scanBack.scope.mine', 'scanBack.scope.all',
  'scanBack.sort.oldest', 'scanBack.sort.newest',
  'scanBack.group.overMonth', 'scanBack.group.weeks', 'scanBack.group.recent',
  'scanBack.drop', 'scanBack.filed', 'scanBack.uploadError',
  'scanBack.autoDropTitle', 'scanBack.autoDropHint', 'scanBack.autoFiled',
  'scanBack.parked', 'scanBack.viewInbox',
  'scanBack.gate.blurb', 'scanBack.gate.upload', 'scanBack.gate.later', 'scanBack.gate.close',
  'scanBack.dock.header', 'scanBack.dock.expand', 'scanBack.dock.collapse',
]

// Counted strings: EN needs _one/_other, AR needs all six CLDR forms.
const COUNTED = ['nav.bell.scanBack', 'scanBack.age', 'scanBack.gate.title',
                 'scanBack.viewAll', 'scanBack.dock.pill']
const AR_FORMS = ['zero', 'one', 'two', 'few', 'many', 'other']

describe('scan-back i18n parity', () => {
  it('provides every scan-back label in both languages', () => {
    expect(KEYS.filter(key => {
      const english = get(en, key)
      const arabic = get(ar, key)
      return !english || !arabic || english === arabic
    })).toEqual([])
  })

  it('provides complete counted labels and interpolates the Arabic count', () => {
    for (const key of COUNTED) {
      for (const form of ['one', 'other']) {
        expect(get(en, `${key}_${form}`), `en: ${key}_${form}`).toBeTruthy()
      }
      for (const form of AR_FORMS) {
        expect(get(ar, `${key}_${form}`), `ar: ${key}_${form}`).toBeTruthy()
      }
      expect(get(ar, `${key}_other`), key).toContain('{{count}}')
    }
  })
})
