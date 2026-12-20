import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'

import { canUsePermanentDutyRoster, dutyCoverApi } from '@/lib/dutyCover'
import { SEED_UNITS } from '@/lib/dutyUnits'
import { useCapabilities } from '@/lib/useCapabilities'

const NO_POSTS: readonly string[] = []

/** Keep roster-backed suggestions without fetching any employee records. */
export function useDutyCoverDestinations(userId: number, unit: string) {
  const { has } = useCapabilities()
  const enabled = canUsePermanentDutyRoster(has)
  const query = useQuery({
    queryKey: ['duty-cover-destinations', userId],
    queryFn: dutyCoverApi.destinationPosts,
    enabled,
  })
  const paths = enabled && !query.isError ? query.data : undefined
  const units = useMemo(() => paths ? [...new Set([...SEED_UNITS, ...Object.keys(paths)])] : SEED_UNITS, [paths])
  const key = unit.trim()
  return { units, posts: paths && Object.hasOwn(paths, key) ? paths[key] : NO_POSTS }
}
