import { describe, expect, it } from 'vitest'

/**
 * A page that reads a language other than the screen's (`lng:`, `getFixedT`)
 * prints raw keys unless its loader is wrapped in `withBothLanguages`. Which
 * pages do is worked out from the source imports, so a new one is caught.
 */
const sources = import.meta.glob<string>(
  ['/src/**/*.{ts,tsx}', '!/src/**/*.test.*', '!/src/test/**'],
  { query: '?raw', import: 'default', eager: true },
)

// These two import every page, so following them would link each page to all others.
const LOADERS = '/src/lib/routeLoaders.ts'
const APP = '/src/App.tsx'

function resolve(from: string, specifier: string): string | undefined {
  let path: string
  if (specifier.startsWith('@/')) path = `/src/${specifier.slice(2)}`
  else if (specifier.startsWith('.')) path = new URL(specifier, `file://${from}`).pathname
  else return undefined
  return [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`, `${path}/index.tsx`].find(
    (candidate) => candidate in sources,
  )
}

function imports(file: string): string[] {
  const code = sources[file].replace(/^(import|export) type [^'"]*?from\s*['"][^'"]+['"]/gm, '')
  return [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)]
    .map((match) => resolve(file, match[1]))
    .filter((found) => found !== undefined)
}

function readsAnotherLanguage(page: string): boolean {
  const seen = new Set([page])
  for (const file of seen) {
    // lib/i18n is the loader itself, not a reader.
    if (file !== '/src/lib/i18n.ts' && /\blng\b\s*[:,}]|\bgetFixedT\b/.test(sources[file])) {
      return true
    }
    for (const next of imports(file)) if (next !== LOADERS && next !== APP) seen.add(next)
  }
  return false
}

const pageImports = (file: string) =>
  [...sources[file].matchAll(/(withBothLanguages\(\s*)?\bimport\(\s*'(@\/pages\/[^']+)'/g)].map(
    ([, wrapped, specifier]) => ({ page: resolve(file, specifier), wrapped: Boolean(wrapped) }),
  )

describe('pages that read the other language', () => {
  it('are all loaded with both languages', () => {
    const loaders = pageImports(LOADERS)
    // A loader written some other way must not drop out of the check unnoticed.
    expect(loaders).toHaveLength(sources[LOADERS].match(/^export const load\w+/gm)!.length)

    const reading = [...loaders, ...pageImports(APP)].filter(({ page }) =>
      readsAnotherLanguage(page!),
    )
    expect(reading).not.toHaveLength(0)
    expect(reading.filter(({ wrapped }) => !wrapped).map(({ page }) => page)).toEqual([])
  })
})
