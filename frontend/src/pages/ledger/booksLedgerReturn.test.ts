import { describe, expect, it } from 'vitest'

import { booksLedgerHref, canStartLedgerBook, ledgerReturnState, readLedgerReturn } from './booksLedgerReturn'

const CAPS = ['books.view', 'documents.generate', 'books.service.General Book', 'books.create', 'books.edit']
const holding = (caps: readonly string[]) => (capability: string) => caps.includes(capability)
const operator = { scoped_role: null }

describe('New book from the Books desk', () => {
  it('needs the desk, the General Book service and Word create and finish', () => {
    expect(canStartLedgerBook(holding(CAPS), operator)).toBe(true)
    for (const missing of CAPS) {
      expect(canStartLedgerBook(holding(CAPS.filter((cap) => cap !== missing)), operator), missing).toBe(false)
    }
    // A scoped role has no Books desk, whatever it holds.
    expect(canStartLedgerBook(holding(CAPS), { scoped_role: 'fleet_reporter' })).toBe(false)
  })

  it('reads back exactly the place it stored', () => {
    const place = { scope: 'done', folder: 3, sort: '-confidentiality' } as const
    expect(readLedgerReturn(ledgerReturnState(place), holding(CAPS), operator)).toEqual(place)
  })

  it.each([
    ['a path', '/ledger?tab=email'],
    ['a URL in place of the place', { booksLedgerReturn: 'https://example.test/' }],
    ['an unknown scope', { booksLedgerReturn: { scope: '/books/9', folder: null, sort: '-date' } }],
    ['a folder that is not an id', { booksLedgerReturn: { scope: 'incoming', folder: '3&book=9', sort: '-date' } }],
    ['a zero folder', { booksLedgerReturn: { scope: 'incoming', folder: 0, sort: '-date' } }],
    ['an unknown sort', { booksLedgerReturn: { scope: 'incoming', folder: null, sort: 'date&tab=email' } }],
    ['another marker', { overlay: true }],
    ['nothing', null],
  ])('returns nowhere for %s', (_label, state) => {
    expect(readLedgerReturn(state, holding(CAPS), operator)).toBeNull()
  })

  it('returns nowhere for a user who cannot open the desk', () => {
    const state = ledgerReturnState({ scope: 'incoming', folder: 3, sort: '-date' })
    expect(readLedgerReturn(state, holding(CAPS.filter((cap) => cap !== 'books.view')), operator)).toBeNull()
    expect(readLedgerReturn(state, holding(CAPS), { scoped_role: 'inmate_reporter' })).toBeNull()
  })

  it('builds only Books desk URLs, with the folder winning over the scope', () => {
    expect(booksLedgerHref({ scope: 'incoming', folder: null, sort: '-date' })).toBe('/ledger?tab=books')
    expect(booksLedgerHref({ scope: 'archived', folder: null, sort: 'ref' })).toBe('/ledger?tab=books&scope=archived&sort=ref')
    expect(booksLedgerHref({ scope: 'done', folder: 3, sort: '-date' }, 42)).toBe('/ledger?tab=books&folder=3&book=42')
  })
})
