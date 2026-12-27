/**
 * i18next bootstrap.
 *
 * Three responsibilities beyond plain language switching:
 *   * Load only the language on screen. The other bundle is fetched when the
 *     user switches, or with a route whose papers are written in it.
 *   * Persist the user's choice in localStorage so the next pywebview launch
 *     comes up in their language without a server round-trip.
 *   * Sync `<html lang>` and `<html dir>` whenever the language changes so
 *     Tailwind's RTL utilities (`ms-*`, `me-*`) and the browser's bidi engine
 *     do the right thing automatically.
 */

import i18n from 'i18next'
import LanguageDetector from 'i18next-browser-languagedetector'
import { initReactI18next } from 'react-i18next'

import { withEveryPluralForm } from '@/lib/pluralForms'
import { toast } from '@/lib/toast'

export const RTL_LANGS = new Set(['ar'])
export type Lang = 'en' | 'ar'

export const SUPPORTED_LANGS: readonly Lang[] = ['en', 'ar']

type Bundle = Record<string, unknown>

// Dynamic on purpose: which bundle is needed is only known at runtime.
const BUNDLES: Record<Lang, () => Promise<{ default: Bundle }>> = {
  en: () => import('@/locales/en.json'),
  ar: () => import('@/locales/ar.json'),
}

void i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    // Bundles arrive through loadLanguage. Whatever is already registered is
    // kept: the test setup loads both up front and this init would drop them.
    resources: { ...i18n.store?.data },
    fallbackLng: 'en',
    supportedLngs: SUPPORTED_LANGS,
    nonExplicitSupportedLngs: true,
    interpolation: { escapeValue: false },
    detection: {
      order: ['localStorage', 'navigator'],
      caches: ['localStorage'],
      lookupLocalStorage: 'gssg.lang',
      // Screens compare with 'ar' exactly, so a browser set to ar-AE is plain Arabic.
      convertDetectedLanguage: (code: string) => (code.startsWith('ar-') ? 'ar' : code),
    },
  })

function applyDir(lang: string): void {
  const root = document.documentElement
  root.lang = lang
  // A regional tag such as ar-AE reads in the direction of its base language.
  root.dir = RTL_LANGS.has(lang.split('-')[0]) ? 'rtl' : 'ltr'
}

applyDir(i18n.language)
i18n.on('languageChanged', applyDir)

export async function loadLanguage(lang: Lang): Promise<void> {
  if (i18n.hasResourceBundle(lang, 'translation')) return
  const { default: bundle } = await BUNDLES[lang]()
  if (i18n.hasResourceBundle(lang, 'translation')) return
  i18n.addResourceBundle(lang, 'translation', withEveryPluralForm(lang, bundle))
}

// The switch asked for last and still downloading. No earlier one may apply.
let pending: Lang | null = null

/** Switch once the language has arrived; a failed download keeps the current one. */
export function setLanguage(lang: Lang): void {
  pending = lang
  const finish = (failed: boolean): void => {
    if (pending !== lang) return
    pending = null
    if (failed) toast.error(i18n.t('common.loadError'))
    else void i18n.changeLanguage(lang)
  }
  if (i18n.hasResourceBundle(lang, 'translation')) finish(false)
  else void loadLanguage(lang).then(() => finish(false), () => finish(true))
}

/** A second press while the other language is still downloading takes the first back. */
export function toggleLanguage(): void {
  const heading = pending ?? (i18n.language.startsWith('ar') ? 'ar' : 'en')
  setLanguage(heading === 'ar' ? 'en' : 'ar')
}

export default i18n
