import { describe, expect, it, vi } from 'vitest'

const request = vi.fn()
vi.mock('@/lib/api', () => ({ request: (...args: unknown[]) => request(...args) }))

import ar from '@/locales/ar.json'
import en from '@/locales/en.json'

import { CLOSURE_REASONS, FEEDBACK_KINDS, FEEDBACK_STATUSES, feedbackApi, routePattern } from './feedback'

describe('feedback labels', () => {
  it('labels every kind, status and closure reason in English and Arabic', () => {
    const groups = { kind: FEEDBACK_KINDS, status: FEEDBACK_STATUSES, closure: CLOSURE_REASONS }
    for (const [locale, tree] of [['en', en], ['ar', ar]] as const) {
      const { kind, status, closure } = tree.feedback
      const labels: Record<string, Record<string, string>> = { kind, status, closure }
      for (const [group, values] of Object.entries(groups)) {
        expect(Object.keys(labels[group]).sort(), `${locale} feedback.${group}`).toEqual([...values].sort())
        for (const value of values) expect(labels[group][value]?.trim(), `${locale} ${group}.${value}`).toBeTruthy()
      }
    }
  })
})

describe('routePattern', () => {
  it.each([
    ['/leaves', '/leaves'],
    ['/feedback/faq?q=private', '/feedback/faq'],
    ['/feedback/42', '/feedback/:id'],
    ['/', '/'],
    ['/books/123?tab=versions#v2', '/books/:id'],
    ['/books/42/word', '/books/:id/word'],
    ['/employees/G1001/edit', '/employees/:id/edit'],
    ['/books/word-templates/3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b', '/books/word-templates/:id'],
    ['/services/General%20Book', '/services/:id'],
    ['/employees/ALPHA/edit?tab=personal', '/employees/:id/edit'],
    ['/employees/%D8%A3%D8%A8', '/employees/:id'],
    ['/unknown/private', '/:id'],
    ['/employees/:id/attendance/print', '/employees/:id/attendance/print'],
    ['/vehicles?plate=12345', '/vehicles'],
  ])('%s → %s', (pathname, pattern) => {
    expect(routePattern(pathname)).toBe(pattern)
  })
})

describe('feedbackApi.listInbox', () => {
  it('sends only the filters that are set', () => {
    void feedbackApi.listInbox({ status: 'closed', unread: false, q: 'FB-0042', kind: undefined })
    expect(request).toHaveBeenLastCalledWith('GET', '/feedback/inbox?status=closed&unread=false&q=FB-0042')
    void feedbackApi.listInbox({ q: '' })
    expect(request).toHaveBeenLastCalledWith('GET', '/feedback/inbox')
  })
})
