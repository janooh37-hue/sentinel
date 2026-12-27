/** Tells a form's own values from what its user put into it. */

/** `value` without its empty parts, which controls report in many shapes.
 *  `false` stays: an unticked box is a choice. */
function filled(value: unknown): unknown {
  if (value === '' || value === null) return undefined
  if (typeof value !== 'object') return value
  const entries = Object.entries(value).flatMap(([key, item]) => {
    const kept = filled(item)
    return kept === undefined ? [] : [[key, kept] as const]
  })
  return entries.length ? Object.fromEntries(entries) : undefined
}

/** One field's value in comparable form. */
export const held = (value: unknown): string | undefined => JSON.stringify(filled(value))

export type FormSnapshot = Record<string, string | undefined>

export const snapshot = (values: Record<string, unknown>): FormSnapshot =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, held(value)]))

export const differs = (a: FormSnapshot, b: FormSnapshot): boolean =>
  Object.keys({ ...a, ...b }).some((key) => a[key] !== b[key])

/** The values a paper has a field for, or with `own` false, those it has none for. */
export const paperValues = (values: Record<string, unknown>, fields: readonly { id: string }[], own = true): Record<string, unknown> =>
  Object.fromEntries(Object.entries(values).filter(([key]) => fields.some((field) => field.id === key) === own))
