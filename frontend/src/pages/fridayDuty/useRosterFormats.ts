import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

export function useRosterFormats() {
  const { i18n } = useTranslation()
  return useMemo(() => {
    const options = { timeZone: 'UTC', numberingSystem: 'latn', calendar: 'gregory' } as const
    return {
      date: new Intl.DateTimeFormat(i18n.language, { ...options, day: 'numeric', month: 'long', year: 'numeric' }),
      month: new Intl.DateTimeFormat(i18n.language, { ...options, month: 'long', year: 'numeric' }),
      stamp: new Intl.DateTimeFormat(i18n.language, { ...options, timeZone: 'Asia/Dubai', dateStyle: 'medium', timeStyle: 'short' }),
      number: new Intl.NumberFormat(i18n.language, { numberingSystem: 'latn' }),
    }
  }, [i18n.language])
}
