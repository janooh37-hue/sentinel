import { useQuery } from '@tanstack/react-query'

import { request } from '@/lib/api'
import type { components } from '@/lib/api.types'
import { useAuth } from '@/lib/authContext'

export const ROUTING_ADMIN_CAP = 'books.routing_admin'
export type LedgerDirectory = components['schemas']['LedgerDirectory']
export type LedgerDirectoryPerson = components['schemas']['LedgerDirectoryPerson']

export function useLedgerDirectory(enabled = true) {
  const { status, user } = useAuth()
  return useQuery({
    queryKey: ['ld-org', user?.id],
    queryFn: ({ signal }) => request<LedgerDirectory>('GET', '/book-post/org/directory', undefined, signal),
    enabled: enabled && status === 'authed',
    staleTime: 15_000,
  })
}

export function departmentLabel(data: LedgerDirectory | undefined, key: string, lang: string): string {
  if (!data) return key
  if (lang.startsWith('ar') && Object.hasOwn(data.department_labels, key)) return data.department_labels[key]
  return Object.hasOwn(data.department_names, key) ? data.department_names[key] : key
}
