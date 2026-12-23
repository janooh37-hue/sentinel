/** URL contract of `/holdings/armory`. Panes patch only their own keys. */
export const ARMORY_PATH = '/holdings/armory'

export const ARMORY_TABS = ['store', 'papers', 'licences'] as const
export type ArmoryTab = (typeof ARMORY_TABS)[number]

export function readArmoryTab(params: URLSearchParams): ArmoryTab {
  const tab = params.get('tab')
  return ARMORY_TABS.find(value => value === tab) ?? 'store'
}

/** Positive integer id from a query key, else `null` (never a guessed record). */
export function readArmoryId(params: URLSearchParams, key: string): number | null {
  const raw = params.get(key)
  if (raw === null || !/^[1-9]\d{0,15}$/.test(raw)) return null
  return Number(raw)
}

/** Copy of `previous` with `patch` applied; `null` removes a key. */
export function patchArmoryParams(previous: URLSearchParams, patch: Readonly<Record<string, string | number | null>>): URLSearchParams {
  const next = new URLSearchParams(previous)
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) next.delete(key)
    else next.set(key, String(value))
  }
  return next
}

/** Detail keys owned by one tab; switching tabs or safes drops them. */
export const ARMORY_NO_DETAIL = { item: null, paper: null, print: null, guard: null } as const
