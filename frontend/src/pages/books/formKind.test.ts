/**
 * formKind — classified General Books carry a REAL subject; the
 * "<form> — <employee>" parsing must never chop it (2026-07-19: a subject
 * containing an em-dash displayed as just its last word, labeled
 * "Other records").
 */

import { describe, it, expect } from 'vitest'

import { recordAbout, subjectEmployeePart } from './formKind'

describe('subjectEmployeePart', () => {
  it('classified subject is shown whole', () => {
    expect(subjectEmployeePart('طلب صيانة — تجربة', { classified: true })).toBe(
      'طلب صيانة — تجربة',
    )
  })

  it('generated-form subjects still split to the employee part', () => {
    expect(subjectEmployeePart('Leave Application Form — Saif Rashed')).toBe('Saif Rashed')
  })
})

describe('recordAbout', () => {
  const book = {
    subject: 'Duty Resumption Form — Saif Rashed',
    classification_code: null,
    employee_name_snapshot: 'Saif Rashed',
    employee_name_ar: 'سيف راشد',
  }

  it('names the employee in the reader language, keeping English when no Arabic name is on file', () => {
    expect(recordAbout(book, 'ar')).toBe('سيف راشد')
    expect(recordAbout(book, 'en')).toBe('Saif Rashed')
    expect(recordAbout({ ...book, employee_name_ar: null }, 'ar')).toBe('Saif Rashed')
  })

  it('never replaces text that is not the employee name', () => {
    expect(recordAbout({ ...book, subject: 'Vehicle handover — fleet 14' }, 'ar')).toBe('fleet 14')
    expect(recordAbout({ ...book, subject: 'Saif Rashed', classification_code: '15/1', employee_name_snapshot: null }, 'ar')).toBe('Saif Rashed')
  })
})
