import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  adoptDraftOwner, clearDraft, draftKeyFor, draftSession, draftVersion, endDraftSession, loadDraft, markDraft,
  markDraftSent, saveDraft, settleDraftJob, unmarkDraft,
} from './formDrafts'

const FORM = 'Report'
const HOUR = 60 * 60 * 1000

beforeEach(() => {
  window.localStorage.clear()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-27T08:00:00Z'))
})

afterEach(() => {
  endDraftSession()
  vi.useRealTimers()
})

describe('form drafts', () => {
  it('neither saves nor restores without a known owner', () => {
    saveDraft(FORM, { subject: 'Anonymous' })
    expect(window.localStorage.getItem(draftKeyFor(FORM))).toBeNull()

    window.localStorage.setItem(draftKeyFor(FORM), JSON.stringify({ subject: 'Left behind', __ownerId: 7, __savedAt: Date.now() }))
    expect(loadDraft(FORM)).toBeNull()
  })

  it('keeps a draft for 24 hours from its last change, then removes it', () => {
    adoptDraftOwner(7)
    saveDraft(FORM, { subject: 'Gate report' })

    vi.advanceTimersByTime(24 * HOUR - 1)
    expect(loadDraft(FORM)).toEqual({ subject: 'Gate report', __ownerId: 7 })

    vi.advanceTimersByTime(1)
    expect(loadDraft(FORM)).toBeNull()
    expect(window.localStorage.getItem(draftKeyFor(FORM))).toBeNull()
  })

  it('removes expired and undated drafts when a session is confirmed', () => {
    adoptDraftOwner(7)
    saveDraft(FORM, { subject: 'Yesterday' })
    window.localStorage.setItem(draftKeyFor('General Book'), JSON.stringify({ subject: 'No date', __ownerId: 7 }))
    vi.advanceTimersByTime(25 * HOUR)

    adoptDraftOwner(7)

    expect(window.localStorage.getItem(draftKeyFor(FORM))).toBeNull()
    expect(window.localStorage.getItem(draftKeyFor('General Book'))).toBeNull()
  })

  it('removes the previous account\u2019s drafts when another account signs in', () => {
    adoptDraftOwner(7)
    saveDraft(FORM, { subject: 'Private' })

    adoptDraftOwner(8)

    expect(window.localStorage.getItem(draftKeyFor(FORM))).toBeNull()
  })

  it('refuses values typed by someone other than the signed-in account', () => {
    adoptDraftOwner(8)
    saveDraft(FORM, { subject: 'Typed by seven', __ownerId: 7 })

    expect(window.localStorage.getItem(draftKeyFor(FORM))).toBeNull()
  })

  it('removes only the version it is given', () => {
    adoptDraftOwner(7)
    const sent = saveDraft(FORM, { subject: 'Sent' })
    saveDraft(FORM, { subject: 'Typed since' })

    clearDraft(FORM, sent)
    expect(loadDraft(FORM)).toMatchObject({ subject: 'Typed since' })

    // Written again unchanged, it is still the same version.
    const held = draftVersion(FORM)
    saveDraft(FORM, { subject: 'Typed since' })
    clearDraft(FORM, held)
    expect(window.localStorage.getItem(draftKeyFor(FORM))).toBeNull()
  })

  it('lets no other account remove a draft', () => {
    adoptDraftOwner(7)
    const mine = saveDraft(FORM, { subject: 'Same words' })
    adoptDraftOwner(8)
    saveDraft(FORM, { subject: 'Same words' })

    clearDraft(FORM, mine)

    expect(loadDraft(FORM)).toMatchObject({ __ownerId: 8 })
  })

  it.each([
    ['sign-out', () => endDraftSession(7)],
    ['a refused session', () => endDraftSession(undefined, draftSession())],
    ['another account signing in', () => adoptDraftOwner(8)],
  ])('still removes the drafts on %s when storage takes no more writes', (_case, end) => {
    adoptDraftOwner(7)
    saveDraft(FORM, { subject: 'Private' })
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })

    end()
    full.mockRestore()

    expect(window.localStorage.getItem(draftKeyFor(FORM))).toBeNull()
  })

  it('lets a job file only the version that was sent', () => {
    adoptDraftOwner(7)
    const sent = saveDraft(FORM, { subject: 'Sent' })
    markDraftSent(FORM, sent, 'save')
    saveDraft(FORM, { subject: 'Typed since' })

    markDraft(FORM, sent, 'save', 'job-1')

    expect(loadDraft(FORM)).not.toHaveProperty('__job')
    expect(loadDraft(FORM)).toMatchObject({ subject: 'Typed since', __sent: ['job-1'] })
  })

  it('keeps the job\u2019s mark when the same text is saved again', () => {
    adoptDraftOwner(7)
    const sent = saveDraft(FORM, { subject: 'Sent' })
    markDraftSent(FORM, sent, 'save')
    markDraft(FORM, sent, 'save', 'job-1')

    saveDraft(FORM, { subject: 'Sent' })

    expect(loadDraft(FORM)).toMatchObject({ __job: 'job-1', __sent: ['job-1'] })
  })

  it('lasts a day from the last change, not from saving the same text again', () => {
    adoptDraftOwner(7)
    saveDraft(FORM, { subject: 'Gate report' })
    vi.advanceTimersByTime(23 * 60 * 60 * 1000)
    saveDraft(FORM, { subject: 'Gate report' })
    vi.advanceTimersByTime(2 * 60 * 60 * 1000)

    expect(loadDraft(FORM)).toBeNull()
  })

  it.each(['is refused', 'fails'])('keeps the doubt about a lost Save when a second one %s', (end) => {
    adoptDraftOwner(7)
    const sent = saveDraft(FORM, { subject: 'Sent' })
    markDraftSent(FORM, sent, 'lost')
    markDraftSent(FORM, sent, 'second')
    if (end === 'is refused') unmarkDraft(FORM, 'second')
    else {
      markDraft(FORM, sent, 'second', 'job-2')
      settleDraftJob(FORM, 'job-2', false)
    }

    expect(loadDraft(FORM)).toMatchObject({ subject: 'Sent', __sent: ['lost'] })
  })

  it('does not hand a doubt about one employee\u2019s form to another\u2019s', () => {
    adoptDraftOwner(7)
    markDraftSent(FORM, saveDraft(FORM, { subject: 'Leave', __employeeId: 'G1' }), 'save')

    saveDraft(FORM, { subject: 'Leave', __employeeId: 'G2' })

    expect(loadDraft(FORM)).not.toHaveProperty('__sent')
  })

  it('stops a tab left from an earlier session once another tab changes the account', () => {
    adoptDraftOwner(7)
    // What the other tab leaves in shared storage after signing in as account 8.
    window.localStorage.setItem('gssg.draft-owner', '8')
    window.localStorage.setItem(draftKeyFor(FORM), JSON.stringify({ subject: 'Eight', __ownerId: 8, __savedAt: Date.now() }))

    saveDraft(FORM, { subject: 'Seven again' })
    expect(loadDraft(FORM)).toBeNull()
    // Its late sign-out leaves the new account's draft alone.
    endDraftSession(7)

    adoptDraftOwner(8)
    expect(loadDraft(FORM)).toEqual({ subject: 'Eight', __ownerId: 8 })
  })
})
