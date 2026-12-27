type Bundle = Record<string, unknown>

/**
 * Some counted strings do not spell out every plural category of their language
 * (Arabic has six). Those counts would fall back to English, which is no longer
 * loaded, and print the raw key, so they read the `_other` form instead.
 * Everything that is not a nested object, arrays included, is passed through.
 */
export function withEveryPluralForm(lang: string, bundle: Bundle): Bundle {
  const categories = new Intl.PluralRules(lang).resolvedOptions().pluralCategories
  const fill = (node: Bundle): Bundle => {
    const out: Bundle = {}
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        out[key] = fill(value as Bundle)
        continue
      }
      out[key] = value
      if (!key.endsWith('_other')) continue
      const base = key.slice(0, -'_other'.length)
      if (base in node) continue
      // A form that is spelled out later in the file overwrites this stand-in.
      for (const category of categories) out[`${base}_${category}`] ??= value
    }
    return out
  }
  return fill(bundle)
}
