/**
 * LanguageToggle — TopNav button that flips i18next between EN and AR
 * and keeps `<html lang>` + `<html dir>` in sync so Tailwind RTL utilities
 * react correctly. The label always shows the *other* language so the
 * action is unambiguous (`English` when currently AR, `العربية` when EN).
 */

import { Languages } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { setLanguage } from '@/lib/i18n'

export function LanguageToggle(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const toggle = (): void => {
    setLanguage(isAr ? 'en' : 'ar')
    // applyDir() listener in lib/i18n.ts sets <html lang+dir>
  }
  return (
    <button
      type="button"
      onClick={toggle}
      className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[0.9em] transition-colors hover:bg-surface-tinted pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] pointer-coarse:justify-center"
      aria-label={t('nav.switchLanguage')}
      title={t('nav.switchLanguage')}
    >
      <Languages aria-hidden className="size-[1.2em] shrink-0" />
      <span data-topnav-language-label lang={isAr ? 'en' : 'ar'}>{t('auth.langToggle')}</span>
    </button>
  )
}
