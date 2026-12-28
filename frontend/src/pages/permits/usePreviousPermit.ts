/** The company's latest permit, and its contents with scans ready to attach to a new one. */
import { useQuery } from '@tanstack/react-query'

import { api, type PermitRead } from '@/lib/api'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { newPerson, newVehicle, type PersonRow, type VehicleRow } from './rosterRows'

/** One key for the spellings of a name, as the server's search (`arabic_fold`) joins them. */
const nameKey = (name: string): string =>
  name
    .replace(/\p{Mn}|\u0640/gu, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .trim()
    .toLowerCase()
export const sameName = (a: string, b: string): boolean => nameKey(a) === nameKey(b)

/** Companies matching what is typed, and the newest permit of an exact match that was not revoked. */
export function usePreviousPermit(company: string, enabled: boolean) {
  const typed = useDebouncedValue(company.trim(), 300)
  const { data } = useQuery({
    queryKey: ['permits-list', 'company', typed],
    queryFn: () => api.listPermits({ company: typed, limit: 100 }),
    enabled: enabled && typed.length >= 2,
    staleTime: 60_000,
  })
  const items = data?.items ?? []
  return {
    companies: [...new Set(items.map((item) => item.company))],
    previous: items.find((item) => item.derived_status !== 'revoked' && sameName(item.company, company)) ?? null,
  }
}

async function scan(name: string | null | undefined, fetcher: () => Promise<Blob>): Promise<File | null> {
  if (!name) return null
  try {
    const blob = await fetcher()
    return new File([blob], name, { type: blob.type })
  } catch {
    // A scan that cannot be fetched shows as missing on the new permit.
    return null
  }
}

/** `withScans` only for someone who may attach them to the new permit. */
export async function loadPreviousPermit(
  id: number,
  withScans: boolean,
): Promise<{ permit: PermitRead; people: PersonRow[]; vehicles: VehicleRow[] }> {
  const permit = await api.getPermit(id)
  const [people, vehicles] = await Promise.all([
    Promise.all(
      permit.people.map(async (person) =>
        newPerson({
          name: person.name,
          uae_id: person.uae_id ?? '',
          role: person.role ?? '',
          nationality: person.nationality ?? '',
          file: await scan(withScans ? person.id_doc_name : null, () => api.fetchPersonDocumentBlob(id, person.id)),
        }),
      ),
    ),
    Promise.all(
      permit.vehicles.map(async (vehicle) =>
        newVehicle({
          plate_no: vehicle.plate_no ?? '',
          plate_emirate: vehicle.plate_emirate ?? '',
          make_model: vehicle.make_model ?? '',
          colour: vehicle.colour ?? '',
          plate_category: vehicle.plate_category ?? '',
          traffic_no: vehicle.traffic_no ?? '',
          reg_expiry: vehicle.reg_expiry ?? '',
          file: await scan(withScans ? vehicle.license_doc_name : null, () => api.fetchVehicleDocumentBlob(id, vehicle.id)),
        }),
      ),
    ),
  ])
  return { permit, people, vehicles }
}
