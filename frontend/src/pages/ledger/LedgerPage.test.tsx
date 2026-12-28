import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./BooksRoutingDesk', () => ({
  BooksRoutingDesk: () => <div data-testid="books-desk">books-desk</div>,
}))

import { LedgerPage } from './LedgerPage'

afterEach(cleanup)

describe('LedgerPage', () => {
  it('renders the Books Ledger desk without the removed Books/Email tab switcher', () => {
    render(<MemoryRouter initialEntries={['/ledger?tab=books']}><LedgerPage /></MemoryRouter>)

    expect(screen.getByTestId('books-desk')).toBeVisible()
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
  })
})
