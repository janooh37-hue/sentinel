/** Cross-stack guard: every permission in the Python catalog sits under a named
 * service with an EN/AR title. Capability labels and descriptions come from the API. */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { buildPermissionGroups, groupCapabilities } from '@/lib/permissionGroups'

import ar from './ar.json'
import en from './en.json'

type Rec = Record<string, unknown>

// Dotted capability ids (`books.approve`) are single JSON keys inside a
// dot-separated path, so the walk must greedily try longer joined keys —
// mirroring i18next's deepFind, which is what resolves these paths at runtime.
function get(o: Rec, path: string): unknown {
  const tokens = path.split('.')
  let current: unknown = o
  let index = 0
  while (index < tokens.length) {
    if (!current || typeof current !== 'object') return undefined
    const record = current as Rec
    let matchedAt = -1
    let value: unknown
    let candidate = ''
    for (let j = index; j < tokens.length; ++j) {
      candidate = candidate ? `${candidate}.${tokens[j]}` : tokens[j]
      const probe = record[candidate]
      if (probe === undefined) continue
      value = probe
      matchedAt = j
      const primitive = probe === null || typeof probe !== 'object'
      if (!(primitive && j < tokens.length - 1)) break
    }
    if (matchedAt < 0) return undefined
    index = matchedAt + 1
    current = value
  }
  return current
}

// Not `new URL(literal, import.meta.url)` on purpose: Vite rewrites that exact
// shape into an asset import, which breaks the read at runtime.
const LOCALES_DIR = dirname(fileURLToPath(import.meta.url))
const CATALOG_SRC = readFileSync(
  resolve(LOCALES_DIR, '../../../backend/app/core/permissions.py'),
  'utf-8',
)
// One or more dot-separated [a-z_] segments: the catalog carries three-part
// ids too (`books.override_state` aside — think `employees.vault.manage`,
// `workforce.attendance.review`), which a single-dot pattern silently drops.
const IDS = [...CATALOG_SRC.matchAll(/Capability\(\s*"([a-z_]+(?:\.[a-z_]+)+)"/g)].map((m) => m[1])

describe('permission catalog i18n completeness', () => {
  it('places every catalog permission under a titled service in both languages', () => {
    expect(IDS.length).toBeGreaterThan(0)
    const everything = new Set(IDS)
    const groups = buildPermissionGroups(
      IDS.map((id) => ({
        id, domain: '', label_en: id, label_ar: null, description_en: '', description_ar: null,
        sensitive: false, requestable: true, default_roles: [],
      })),
      { effective: everything, roleDefaults: everything, ceiling: null },
    )
    expect(groups.find((group) => group.id === 'more')?.actions ?? []).toEqual([])
    expect(new Set(groups.flatMap(groupCapabilities))).toEqual(everything)
    for (const group of groups) {
      const path = `access.permissions.groups.${group.id}`
      expect(get(en, path), `en: ${path}`).toBeTruthy()
      expect(get(ar, path), `ar: ${path}`).toBeTruthy()
    }
  })
})

describe('vehicle navigation i18n', () => {
  it('provides the Vehicles label in English and Arabic', () => {
    expect(get(en as unknown as Rec, 'nav.vehicles')).toBe('Vehicles')
    expect(get(ar as unknown as Rec, 'nav.vehicles')).toBe('المركبات')
  })
})

describe('Mirror editor bilingual copy', () => {
  it('ships every new EN/AR label and complete count plurals', () => {
    const missing: string[] = []
    const sharedKeys = [
      'access.permissions.mirror.pickUser',
      'access.permissions.mirror.nothingVisible',
      'access.permissions.mirror.userNotFound',
      'access.permissions.mirror.dutyTransfer',
      'access.permissions.mirror.people',
      'access.permissions.mirror.searchPeople',
      'access.permissions.mirror.openPreview',
      'access.permissions.mirror.closePreview',
      'requireCap.notRequestable',
    ]
    for (const [locale, tree] of [['en', en], ['ar', ar]] as const) {
      for (const key of sharedKeys) {
        if (!get(tree as unknown as Rec, key)) missing.push(`${locale} ${key}`)
      }
    }
    for (const suffix of ['one', 'other']) {
      if (!get(en as unknown as Rec, `access.permissions.mirror.availableCount_${suffix}`)) {
        missing.push(`en availableCount_${suffix}`)
      }
      if (!get(en as unknown as Rec, `access.permissions.mirror.hiddenLabel_${suffix}`)) {
        missing.push(`en hiddenLabel_${suffix}`)
      }
      if (!get(en as unknown as Rec, `access.permissions.mirror.peopleCount_${suffix}`)) {
        missing.push(`en peopleCount_${suffix}`)
      }
    }
    for (const suffix of ['zero', 'one', 'two', 'few', 'many', 'other']) {
      if (!get(ar as unknown as Rec, `access.permissions.mirror.availableCount_${suffix}`)) {
        missing.push(`ar availableCount_${suffix}`)
      }
      if (!get(ar as unknown as Rec, `access.permissions.mirror.hiddenLabel_${suffix}`)) {
        missing.push(`ar hiddenLabel_${suffix}`)
      }
      if (!get(ar as unknown as Rec, `access.permissions.mirror.peopleCount_${suffix}`)) {
        missing.push(`ar peopleCount_${suffix}`)
      }
    }
    expect(missing).toEqual([])
  })
})
