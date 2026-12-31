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

import type { TodayItem } from '@/lib/api'

export function isoDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function dayDiff(iso: string): number {
  const today = new Date(`${isoDate(new Date())}T00:00:00`)
  const target = new Date(`${iso}T00:00:00`)
  return Math.round((target.getTime() - today.getTime()) / 86400000)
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
