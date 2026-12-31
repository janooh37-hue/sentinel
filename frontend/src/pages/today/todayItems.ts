import { queryOptions } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import {
  AlarmClockPlus,
  ClipboardList,
  FileSearch,
  FileSignature,
  FileText,
  IdCard,
  ScanLine,
  type LucideIcon,
} from 'lucide-react'

import { siteToday } from '@/components/employees/useAttendanceAttention'
import { api, type TodayItem } from '@/lib/api'

export const todayQuery = queryOptions({
  queryKey: ['today'],
  queryFn: ({ signal }) => api.getToday(signal),
  meta: { dropOnRefusal: true },
  gcTime: 0,
  refetchOnMount: 'always',
})

// Compare calendar days, not local midnights. Read the site clock once per list.
export function daysFromToday(): (iso: string) => number {
  const today = Date.parse(siteToday())
  return (iso) => (Date.parse(iso) - today) / 86400000
}

const ICONS: Record<TodayItem['kind'] | 'reminder', LucideIcon> = {
  sign: FileSignature,
  review: FileSearch,
  returned: FileText,
  renewal: IdCard,
  scan: ScanLine,
  task: ClipboardList,
  reminder: AlarmClockPlus,
}
export const todayIcon = (kind: TodayItem['kind'] | 'reminder'): LucideIcon => ICONS[kind]

export function todayText(item: TodayItem, t: TFunction, language: string): { title: string; subtitle?: string } {
  if (item.kind === 'sign' || item.kind === 'review' || item.kind === 'scan')
    return { title: t(`today.items.${item.kind}`, { count: item.count ?? 0 }) }
  if (item.kind === 'renewal') {
    const days = item.count ?? 0
    return {
      title: `${(language.startsWith('ar') && item.title_ar) || item.title} · ${t(`today.docType.${item.subtitle ?? 'uae_id'}`)}`,
      subtitle:
        days < 0
          ? t('today.items.expiredDays', { count: -days })
          : t('today.items.expiresInDays', { count: days }),
    }
  }
  return {
    title: item.title || item.ref || '',
    subtitle: (language.startsWith('ar') && item.subtitle_ar) || item.subtitle || undefined,
  }
}
