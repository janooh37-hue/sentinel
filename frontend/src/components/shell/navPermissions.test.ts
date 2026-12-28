import { describe, expect, it } from 'vitest'

import { NAV_ITEMS } from './navItems'
import {
  isApprovalsSignalAvailable,
  isNavEntryAllowed,
  SECTION_ENTRIES,
  SIGNAL_ENTRIES,
} from './navCustomization'

const expectedPrimaryCaps: Record<string, string | undefined> = {
  '/': undefined,
  '/employees': 'employees.view',
  '/vehicles': 'vehicles.view',
  '/holdings': undefined,
  '/ledger': 'books.ledger',
  '/email': 'ledger.view',
  '/leaves': 'leaves.view',
  '/services': undefined,
  '/books': 'books.view',
  '/permits': 'permits.view',
}

describe('permission-aware navigation', () => {
  it('assigns every primary destination its route capability while Dashboard stays public', () => {
    expect(Object.fromEntries(NAV_ITEMS.map((item) => [item.to, item.cap]))).toEqual(
      expectedPrimaryCaps,
    )
  })

  it('does not offer generation without the ability to view the resulting record', () => {
    for (const entries of [NAV_ITEMS, SECTION_ENTRIES]) {
      const services = entries.find(item => item.to === '/services')!
      expect(isNavEntryAllowed(services, cap => cap === 'documents.generate')).toBe(false)
      expect(isNavEntryAllowed(services, cap => cap === 'books.view')).toBe(false)
      expect(isNavEntryAllowed(services, cap => ['documents.generate', 'books.view'].includes(cap))).toBe(true)
      expect(isNavEntryAllowed(services, cap => ['documents.generate', 'books.ledger'].includes(cap))).toBe(true)
      expect(isNavEntryAllowed(services, cap => cap === 'friday_duty.manage')).toBe(true)
    }
  })

  it('keeps every destination off the /assets build-file prefix', () => {
    // The backend mounts Vite's hashed files at /assets and the service worker
    // caches /assets/* cache-first forever, so a page there would 404 on reload
    // and could be pinned stale by installed apps.
    for (const { to } of NAV_ITEMS) {
      expect(to === '/assets' || to.startsWith('/assets/')).toBe(false)
    }
  })

  it.each([
    { caps: [], allowed: false },
    { caps: ['books.ledger'], allowed: true },
    { caps: ['books.view'], allowed: false },
    { caps: ['ledger.view'], allowed: false },
  ])('gates Books Ledger on books.ledger: $caps', ({ caps, allowed }) => {
    const entry = NAV_ITEMS.find((item) => item.to === '/ledger')!
    expect(isNavEntryAllowed(entry, (cap) => caps.includes(cap))).toBe(allowed)
    const dockEntry = SECTION_ENTRIES.find((item) => item.to === '/ledger')!
    expect(isNavEntryAllowed(dockEntry, (cap) => caps.includes(cap))).toBe(allowed)
  })

  it.each([
    { caps: [], allowed: false },
    { caps: ['ledger.view'], allowed: true },
    { caps: ['books.ledger'], allowed: false },
    { caps: ['books.view'], allowed: false },
  ])('gates Email on ledger.view: $caps', ({ caps, allowed }) => {
    const entry = NAV_ITEMS.find((item) => item.to === '/email')!
    expect(isNavEntryAllowed(entry, (cap) => caps.includes(cap))).toBe(allowed)
    const dockEntry = SECTION_ENTRIES.find((item) => item.to === '/email')!
    expect(isNavEntryAllowed(dockEntry, (cap) => caps.includes(cap))).toBe(allowed)
  })

  it.each([
    { caps: ['workforce.duty_cover.manage'], allowed: true },
    { caps: ['workforce.people.view'], allowed: true },
    { caps: ['friday_duty.manage'], allowed: true },
    { caps: ['friday_duty.view'], allowed: true },
    { caps: ['documents.generate'], allowed: false },
    { caps: ['books.view'], allowed: false },
    { caps: ['books.ledger'], allowed: false },
    { caps: ['documents.generate', 'books.view'], allowed: true },
    { caps: ['documents.generate', 'books.ledger'], allowed: true },
  ])('allows Services only when the catalog can be opened: $caps', ({ caps, allowed }) => {
    for (const entries of [NAV_ITEMS, SECTION_ENTRIES]) {
      const entry = entries.find((item) => item.to === '/services')!
      expect(isNavEntryAllowed(entry, (cap) => caps.includes(cap))).toBe(allowed)
    }
  })

  it('keeps Services behind document caps for scoped roles even with Friday or cover grants', () => {
    for (const entries of [NAV_ITEMS, SECTION_ENTRIES]) {
      const entry = entries.find((item) => item.to === '/services')!
      for (const grant of ['friday_duty.view', 'friday_duty.manage', 'workforce.people.view', 'workforce.duty_cover.manage']) {
        expect(isNavEntryAllowed(entry, (cap) => cap === grant, true)).toBe(false)
      }
      expect(isNavEntryAllowed(
        entry,
        (cap) => ['documents.generate', 'books.view'].includes(cap),
        true,
      )).toBe(true)
      expect(isNavEntryAllowed(
        entry,
        (cap) => ['documents.generate', 'books.ledger'].includes(cap),
        true,
      )).toBe(false)
    }
  })

  it.each([
    { caps: [], allowed: false },
    { caps: ['uniform.view'], allowed: true },
    { caps: ['store.view'], allowed: true },
    { caps: ['armory.view'], allowed: true },
    { caps: ['armory.edit'], allowed: false },
  ])('allows Assets with any section view capability: $caps', ({ caps, allowed }) => {
    for (const entries of [NAV_ITEMS, SECTION_ENTRIES]) {
      const entry = entries.find((item) => item.to === '/holdings')!
      expect(entry.anyCaps).toEqual(['store.view', 'uniform.view', 'armory.view'])
      expect(isNavEntryAllowed(entry, (cap) => caps.includes(cap))).toBe(allowed)
    }
  })

  it('gates settings and waiting signals with every destination capability', () => {
    const sections = Object.fromEntries(SECTION_ENTRIES.map((entry) => [entry.to, entry.cap]))
    expect(sections['/settings']).toBe('settings.view')

    const signals = Object.fromEntries(
      SIGNAL_ENTRIES.map((entry) => [
        entry.id,
        { cap: entry.cap, caps: entry.caps, to: entry.to },
      ]),
    )
    expect(signals).toMatchObject({
      // No static capability gate: assignment-aware, resolved at render time
      // via `isApprovalsSignalAvailable` from the caller's approvals
      // summary — never merely `books.approve` (a review-only user with no
      // signing capability still needs this entry for their own work).
      'sig:approvals': {
        cap: undefined,
        caps: undefined,
        to: '/books/approvals',
      },
      'sig:scanback': { caps: ['books.view', 'books.edit'], to: '/scan-back' },
      'sig:ledgerUnread': { cap: 'ledger.view', to: '/email' },
      'sig:inbox': { cap: 'books.ledger', to: '/ledger?tab=books&scope=incoming' },
    })
  })

  it('allows an entry only when its single cap and every multi-cap are granted', () => {
    const entry = { cap: 'ledger.view', caps: ['books.view', 'books.approve'] }
    expect(
      isNavEntryAllowed(entry, (capability) =>
        ['ledger.view', 'books.view', 'books.approve'].includes(capability),
      ),
    ).toBe(true)
    expect(
      isNavEntryAllowed(entry, (capability) =>
        ['ledger.view', 'books.view'].includes(capability),
      ),
    ).toBe(false)
  })

  it('makes the approvals signal available for review-only work, not merely books.approve', () => {
    expect(
      isApprovalsSignalAvailable({ can_view_sent: false, available_received_kinds: ['reviewer'] }),
    ).toBe(true)
    expect(isApprovalsSignalAvailable({ can_view_sent: true, available_received_kinds: [] })).toBe(
      true,
    )
    expect(
      isApprovalsSignalAvailable({ can_view_sent: false, available_received_kinds: [] }),
    ).toBe(false)
    expect(isApprovalsSignalAvailable(undefined)).toBe(false)
  })
})
