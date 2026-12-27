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
    },
  })

function applyDir(lang: string): void {
  const root = document.documentElement
  root.lang = lang
  root.dir = RTL_LANGS.has(lang) ? 'rtl' : 'ltr'
}

applyDir(i18n.language)
i18n.on('languageChanged', applyDir)

/**
 * Some counted strings do not spell out every plural category of their language
 * (Arabic has six). Those counts would fall back to English, which is no longer
 * loaded, and print the raw key, so they read the `_other` form instead.
 */
function withEveryPluralForm(lang: Lang, bundle: Bundle): Bundle {
  const categories = new Intl.PluralRules(lang).resolvedOptions().pluralCategories
  const fill = (node: Bundle): Bundle => {
    const out: Bundle = {}
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'object' && value !== null) {
        out[key] = fill(value as Bundle)
        continue
      }
      out[key] = value
      if (!key.endsWith('_other')) continue
      const base = key.slice(0, -'_other'.length)
      if (base in node) continue
      // A form that is spelled out later in the file overwrites this stand-in.
      for (const category of categories) out[`${base}_${category}`] ??= value
    }
    return out
  }
  return fill(bundle)
}

export async function loadLanguage(lang: Lang): Promise<void> {
  if (i18n.hasResourceBundle(lang, 'translation')) return
  const { default: bundle } = await BUNDLES[lang]()
  if (i18n.hasResourceBundle(lang, 'translation')) return
  i18n.addResourceBundle(lang, 'translation', withEveryPluralForm(lang, bundle))
}

/** Switch once the language has arrived; a failed download keeps the current one. */
export function setLanguage(lang: Lang): void {
  if (i18n.hasResourceBundle(lang, 'translation')) {
    void i18n.changeLanguage(lang)
    return
  }
  void loadLanguage(lang).then(
    () => i18n.changeLanguage(lang),
    () => toast.error(i18n.t('common.loadError')),
  )
}

export default i18n
