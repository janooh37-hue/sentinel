import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { FilterSheet } from './filter-sheet'

function swipe(dy: number, dx = 0) {
  const header = screen.getByRole('dialog').querySelector('header')!
  fireEvent.touchStart(header, { touches: [{ identifier: 1, clientX: 100, clientY: 100 }], changedTouches: [{ identifier: 1, clientX: 100, clientY: 100 }] })
  fireEvent.touchEnd(header, { changedTouches: [{ identifier: 1, clientX: 100 + dx, clientY: 100 + dy }] })
}

it('dismisses an uncontrolled sheet on a deliberate downward header swipe', () => {
  render(<FilterSheet title="Filters" triggerLabel="Open filters" activeCount={0}><input aria-label="Search" /></FilterSheet>)
  fireEvent.click(screen.getByRole('button', { name: 'Open filters' }))
  swipe(30)
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  swipe(80, 100)
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  swipe(80)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('requests controlled dismissal and waits for the owner to close it', () => {
  const onOpenChange = vi.fn()
  const view = render(<FilterSheet open onOpenChange={onOpenChange} title="Filters" triggerLabel="Open filters" activeCount={0}>Controls</FilterSheet>)
  swipe(80)
  expect(onOpenChange).toHaveBeenCalledWith(false)
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  view.rerender(<FilterSheet open={false} onOpenChange={onOpenChange} title="Filters" triggerLabel="Open filters" activeCount={0}>Controls</FilterSheet>)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
