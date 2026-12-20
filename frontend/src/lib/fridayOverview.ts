import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { request } from '@/lib/api'
import type { components } from '@/lib/api.types'
import { FRIDAY_DUTY_MANAGE_CAP } from '@/lib/fridayDutyAccess'
import { useCapabilities } from '@/lib/useCapabilities'

export type FridayOverview = components['schemas']['FridayOverview']
export type FridaySchedule = FridayOverview['assignments'][number]

export function fridayStatusKey({ status, cover }: FridaySchedule) {
  return cover && status === 'work' ? 'fridayContext.cover' : `fridayContext.status.${status}`
}

export function fridayDateFormatter(language: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(language, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
    calendar: 'gregory',
    numberingSystem: 'latn',
  })
}

export function useFridayOverview(
  enabled: boolean,
  start?: string,
  end?: string,
) {
  const { has } = useCapabilities()
  const access = has(FRIDAY_DUTY_MANAGE_CAP) ? 'manage' : 'view'
  const client = useQueryClient()
  useEffect(() => {
    if (access !== 'view') return
    client.removeQueries({
      queryKey: ['friday-duty', 'overview'],
      predicate: (query) => query.queryKey.at(-1) !== 'view',
    })
  }, [access, client])
  return useQuery({
    queryKey: ['friday-duty', 'overview', start, end, access],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams()
      if (start !== undefined) params.set('start', start)
      if (end !== undefined) params.set('end', end)
      const suffix = params.size ? `?${params}` : ''
      return request<FridayOverview>('GET', `/friday-duty/overview${suffix}`, undefined, signal)
    },
    enabled,
    retry: false,
  })
}
