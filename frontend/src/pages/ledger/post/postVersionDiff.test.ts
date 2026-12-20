import { describe, expect, it } from 'vitest'
import { diffPostText, postBodyText } from './postVersionDiff'

describe('correspondence version text', () => {
  it('keeps unchanged words between Arabic and English edits recognizable', () => {
    const before = 'بحاجة لمراجعة خطة Finance هذا الأسبوع'
    const after = 'بحاجة لاعتماد خطة Clinic هذا الأسبوع'
    const chunks = diffPostText(before, after)

    expect(chunks.filter(({ kind }) => kind !== 'added').map(({ text }) => text).join('')).toBe(before)
    expect(chunks.filter(({ kind }) => kind !== 'removed').map(({ text }) => text).join('')).toBe(after)
    expect(chunks.some(({ kind, text }) => kind === 'same' && text.includes('خطة'))).toBe(true)
    expect(chunks.some(({ kind, text }) => kind === 'removed' && text.includes('Finance'))).toBe(true)
    expect(chunks.some(({ kind, text }) => kind === 'added' && text.includes('Clinic'))).toBe(true)
  })

  it('preserves common closing text after a long inserted paragraph', () => {
    const signoff = 'Regards,\nFinance Department'
    const intro = 'Kindly review the following.\n\n'
    const insertion = `${'Listed balances are preliminary pending reconciliation. '.repeat(23)}\n\n`
    const chunks = diffPostText(intro + signoff, intro + insertion + signoff)

    expect(chunks.filter(({ kind }) => kind === 'removed')).toEqual([])
    expect(chunks.filter(({ kind }) => kind === 'added').map(({ text }) => text).join('')).toBe(insertion)
  })

  it('compares the written text across formatting and explicit line breaks', () => {
    expect(postBodyText('<p>التقرير <strong>الشهري</strong></p><p>Finance<br>Operations</p>')).toBe('التقرير الشهري\nFinance\nOperations')
  })
})
