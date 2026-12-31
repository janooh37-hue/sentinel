import { queryOptions } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import {
  AlarmClockPlus,
  ClipboardList,
  FileSearch,
  FileSignature,
  FileText,
  IdCard,
  MessageCircleQuestion,
  ScanLine,
  type LucideIcon,
} from 'lucide-react'

import { siteToday } from '@/components/employees/useAttendanceAttention'
import { api, type TodayItem, type TodaySource } from '@/lib/api'
import { canOpenPapers } from '@/lib/paperAccess'

export const todayQuery = queryOptions({
  queryKey: ['today'],
  queryFn: ({ signal }) => api.getToday(signal),
  meta: { dropOnRefusal: true },
  gcTime: 0,
  refetchOnMount: 'always',
})

// A capability refresh can succeed while the work list is still offline.
export function canShowSource(key: TodaySource['key'], has: (cap: string) => boolean): boolean {
  switch (key) {
    case 'renewals': return has('expiry.view')
    case 'scans': return has('documents.scan')
    case 'tasks': return has('books.ledger')
    case 'requests': return has('portal.manage')
    case 'returned': return canOpenPapers(has)
    case 'sign': return true // A pending review grants its own access.
  }
}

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
  request: MessageCircleQuestion,
  reminder: AlarmClockPlus,
}
export const todayIcon = (kind: TodayItem['kind'] | 'reminder'): LucideIcon => ICONS[kind]

export function todayText(item: TodayItem, t: TFunction, language: string): { title: string; subtitle?: string } {
  if (item.kind === 'sign' || item.kind === 'review' || item.kind === 'scan' || item.kind === 'request')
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
