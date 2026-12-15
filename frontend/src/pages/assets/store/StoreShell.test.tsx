import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import i18n from '@/lib/i18n'
import { StoreSubTabs } from './StoreShell'

it.each(['ltr', 'rtl'])('reveals the deep-linked store section and follows keyboard focus in %s', async dir => {
  const user = userEvent.setup()
  const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  try {
    render(<MemoryRouter initialEntries={['/holdings/store/counts/42']}>
      <div dir={dir}><StoreSubTabs /></div>
    </MemoryRouter>)
    const counts = screen.getByRole('link', { current: 'page' })
    expect(counts).toHaveAttribute('href', '/holdings/store/counts')
    expect(reveal.mock.contexts).toContain(counts)
    counts.focus()
    await user.keyboard(dir === 'ltr' ? '{ArrowRight}' : '{ArrowLeft}')
    const disposals = screen.getByRole('link', { name: i18n.t('assets.store.tabs.disposals') })
    expect(disposals).toHaveFocus()
    expect(reveal.mock.contexts.at(-1)).toBe(disposals)
    await user.keyboard('{Home}')
    expect(document.activeElement).toHaveAttribute('href', '/holdings/store')
    await user.keyboard('{End}{Enter}')
    expect(screen.getByRole('link', { current: 'page' })).toBe(disposals)
  } finally {
    reveal.mockRestore()
  }
})
