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

/** Whether the values hold anything written. A table row's serial number is not. */
export function hasText(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== ''
  return typeof value === 'object' && value !== null &&
    Object.entries(value).some(([key, item]) => key !== 'sno' && hasText(item))
}

/** Whether a carried value says something. The default record level does not. */
export const isSet = (value: unknown): boolean =>
  typeof value === 'number' || (value !== 'general' && hasText(value))
