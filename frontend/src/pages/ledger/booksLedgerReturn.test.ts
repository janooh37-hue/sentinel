import { describe, expect, it } from 'vitest'

import { booksLedgerHref, createdRecordState, ledgerPaperServices, ledgerReturnState, readCreatedRecord, readLedgerReturn } from './booksLedgerReturn'

const CAPS = ['books.ledger', 'documents.generate', 'books.service.General Book', 'books.create', 'books.edit']
const holding = (caps: readonly string[]) => (capability: string) => caps.includes(capability)
const operator = { scoped_role: null }

describe('New book from the Books desk', () => {
  it('needs the desk, the paper’s own service and Word create and finish', () => {
    const shared = CAPS.filter((cap) => !cap.startsWith('books.service.'))
    const both = [...CAPS, 'books.service.Report']
    expect(ledgerPaperServices(holding(CAPS), operator)).toEqual(['General Book'])
    expect(ledgerPaperServices(holding([...shared, 'books.service.Report']), operator)).toEqual(['Report'])
    expect(ledgerPaperServices(holding(both), operator)).toEqual(['General Book', 'Report'])
    // Whoever creates a paper may finish it, except a correspondent who lost that.
    const unfinished = holding(both.filter((cap) => cap !== 'books.edit'))
    expect(ledgerPaperServices(unfinished, operator)).toEqual(['General Book', 'Report'])
    expect(ledgerPaperServices(unfinished, { ...operator, role: 'correspondent' })).toEqual([])
    for (const missing of shared.filter((cap) => cap !== 'books.edit')) {
      expect(ledgerPaperServices(holding(both.filter((cap) => cap !== missing)), operator), missing).toEqual([])
    }
    // A scoped role has no Books desk, whatever it holds.
    expect(ledgerPaperServices(holding(both), { scoped_role: 'fleet_reporter' })).toEqual([])
  })

  it('only attaches a completed Record to the originating account and draft, never via the URL', () => {
    const place = { accountId: 8, draftId: 29, revision: 5 }
    const state = createdRecordState(place, 42)
    const author = { ...operator, id: 8 }
    expect(booksLedgerHref(place, 42)).toBe('/ledger?tab=books&box=drafts&post=29')
    expect(readCreatedRecord(state, holding(CAPS), author, 29)).toEqual({ id: 42, revision: 5 })
    expect(readCreatedRecord(state, holding(CAPS), { ...author, id: 9 }, 29)).toBeNull()
    expect(readCreatedRecord(state, holding(CAPS), author, 30)).toBeNull()
    expect(readCreatedRecord(ledgerReturnState(place), holding(CAPS), author, 29)).toBeNull()
    expect(readCreatedRecord({ ...state, createdRecord: -1 }, holding(CAPS), author, 29)).toBeNull()
  })

  it('reads back exactly the place it stored', () => {
    const place = { box: 'done', folder: 3 } as const
    expect(readLedgerReturn(ledgerReturnState(place), holding(CAPS), operator)).toEqual(place)
  })

  it.each([
    ['a path', '/ledger?tab=email'],
    ['a URL in place of the place', { booksLedgerReturn: 'https://example.test/' }],
    ['an unknown box', { booksLedgerReturn: { box: '/books/9', folder: null } }],
    ['a folder that is not an id', { booksLedgerReturn: { box: 'inbox', folder: '3&book=9' } }],
    ['a zero folder', { booksLedgerReturn: { box: 'inbox', folder: 0 } }],
    ['another marker', { overlay: true }],
    ['nothing', null],
  ])('returns nowhere for %s', (_label, state) => {
    expect(readLedgerReturn(state, holding(CAPS), operator)).toBeNull()
  })

  it('returns nowhere for a user who cannot open the desk', () => {
    const state = ledgerReturnState({ box: 'inbox', folder: 3 })
    expect(readLedgerReturn(state, holding(CAPS.filter((cap) => cap !== 'books.ledger')), operator)).toBeNull()
    expect(readLedgerReturn(state, holding(['books.view', 'documents.generate', 'books.service.General Book', 'books.create', 'books.edit']), operator)).toBeNull()
    expect(readLedgerReturn(state, holding(CAPS), { scoped_role: 'inmate_reporter' })).toBeNull()
  })

  it('builds only Books desk URLs, with the folder winning over the box', () => {
    expect(booksLedgerHref({ box: 'inbox', folder: null })).toBe('/ledger?tab=books&box=inbox')
    expect(booksLedgerHref({ box: 'done', folder: 3 }, 42)).toBe('/ledger?tab=books&folder=3&book=42')
  })
})
