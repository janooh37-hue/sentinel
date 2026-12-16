import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import { EmployeeTabChips } from './EmployeeTabChips'

const counts = {
  documents: 2, leaves: '0d', absences: 0, violations: 0, activity: 0, messages: 0, profileGaps: 0, attendance: null,
}

test.each([
  ['ltr', 'ArrowRight', 'ArrowLeft'],
  ['rtl', 'ArrowLeft', 'ArrowRight'],
])('arrows move focus in %s without activating a panel until Enter or Space', async (dir, next, previous) => {
  const original = document.documentElement.dir
  document.documentElement.dir = dir
  try {
    const user = userEvent.setup()
    const change = vi.fn()
    render(<EmployeeTabChips active="profile" counts={counts} onChange={change} />)
    const profile = screen.getByRole('tab', { selected: true })
    const docs = screen.getByRole('tab', { name: /Documents/ })
    const last = screen.getAllByRole('tab').at(-1)
    await user.tab()
    expect(profile).toHaveFocus()
    await user.keyboard(`{${previous}}`)
    expect(last).toHaveFocus()
    await user.keyboard('{Home}')
    expect(profile).toHaveFocus()
    await user.keyboard('{End}')
    expect(last).toHaveFocus()
    await user.keyboard(`{${next}}{${next}}`)
    expect(docs).toHaveFocus()
    expect(change).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(change).toHaveBeenLastCalledWith('documents')
    await user.keyboard(`{${previous}} `)
    expect(change).toHaveBeenLastCalledWith('profile')
  } finally {
    document.documentElement.dir = original
  }
})
