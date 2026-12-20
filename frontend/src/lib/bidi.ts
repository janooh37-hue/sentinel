/** Wrap a string in Unicode First-Strong-Isolate / Pop-Directional-Isolate chars.
 * Prevents LTR fragments (ref numbers, Latin names) from scrambling when
 * embedded in Arabic (RTL) text. */
export const bidi = (s: string): string => `⁨${s}⁩`

/** Wrap a string in Unicode Left-to-Right-Isolate (U+2066) / Pop-Directional-Isolate (U+2069).
 * Use for times, references, and IDs embedded inside plain RTL strings. */
export const ltr = (s: string): string => `\u2066${s}\u2069`
