import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DialogBody, DialogShell } from '@/components/forms/DialogShell'
import i18n from '@/lib/i18n'
import { ConfirmDialog } from './confirm-dialog'
import { DialogContent, DialogRoot, DialogTitle } from './dialog'
import { Sheet, SheetClose, SheetContent, SheetTitle } from './sheet'

beforeEach(async () => {
  await i18n.changeLanguage('en')
})

describe('ConfirmDialog autofocus', () => {
  it('focuses Cancel for destructive confirmation so Enter does not confirm', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    const onOpenChange = vi.fn()
    render(<ConfirmDialog open onOpenChange={onOpenChange} title="Delete record?" description="Cannot undo" confirmLabel="Delete" destructive onConfirm={onConfirm} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus())
    await user.keyboard('{Enter}')
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps first-action autofocus for ordinary confirmation', async () => {
    render(<ConfirmDialog open onOpenChange={vi.fn()} title="Continue?" description="Review complete" onConfirm={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm' })).toHaveFocus())
  })
})

function ControlledOverlay({ sheet = false, explicit = false }: { sheet?: boolean; explicit?: boolean }) {
  const [open, setOpen] = useState(false)
  const returnFocusRef = useRef<HTMLButtonElement>(null)
  return <>
    <button ref={returnFocusRef}>Stable return target</button>
    <button onClick={() => setOpen(true)}>Open editor</button>
    {sheet ? <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent returnFocusRef={explicit ? returnFocusRef : undefined} aria-describedby={undefined}>
        <SheetTitle>Editor</SheetTitle>
        <SheetClose>Close editor</SheetClose>
      </SheetContent>
    </Sheet> : open && <DialogShell open onOpenChange={setOpen} title="Editor" description="Edit record" returnFocusRef={explicit ? returnFocusRef : undefined}>
      <input aria-label="Name" />
    </DialogShell>}
  </>
}

describe('Controlled overlay focus return', () => {
  it.each([false, true])('returns focus to the opener after Escape (sheet=%s)', async (sheet) => {
    const user = userEvent.setup()
    render(<ControlledOverlay sheet={sheet} />)
    const opener = screen.getByRole('button', { name: 'Open editor' })
    await user.click(opener)
    expect(screen.getByRole('dialog', { name: 'Editor' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it.each([false, true])('prefers an explicit return target over captured focus (sheet=%s)', async (sheet) => {
    const user = userEvent.setup()
    render(<ControlledOverlay sheet={sheet} explicit />)
    const target = screen.getByRole('button', { name: 'Stable return target' })
    await user.click(screen.getByRole('button', { name: 'Open editor' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(target).toHaveFocus())
  })

  it('honors an explicit close autofocus handler', async () => {
    const user = userEvent.setup()
    const target = document.createElement('button')
    document.body.append(target)
    const onCloseAutoFocus = vi.fn((event: Event) => {
      event.preventDefault()
      target.focus()
    })
    const { rerender } = render(<DialogRoot open><DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus}><DialogTitle>Editor</DialogTitle></DialogContent></DialogRoot>)
    await user.tab()
    rerender(<DialogRoot open={false}><DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus}><DialogTitle>Editor</DialogTitle></DialogContent></DialogRoot>)
    await waitFor(() => expect(target).toHaveFocus())
    expect(onCloseAutoFocus).toHaveBeenCalledOnce()
    target.remove()
  })
})


afterEach(() => vi.unstubAllGlobals())

it('keeps a mobile form sheet and its submit footer above the keyboard, restoring after dismissal', () => {
  const viewport = Object.assign(new EventTarget(), { height: 500, offsetTop: 0, scale: 1 })
  vi.stubGlobal('visualViewport', viewport)
  vi.stubGlobal('innerHeight', 800)
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  render(<DialogShell open onOpenChange={vi.fn()} title="Editor" description="Edit record"><form><input aria-label="Name" /><button type="submit">Save</button></form></DialogShell>)
  const dialog = screen.getByRole('dialog')
  expect(dialog.style.bottom).toBe('300px')
  expect(dialog.style.top).toBe('auto')
  expect(dialog.style.maxHeight).toBe('484px')
  // Fractional CSS pixels at display scaling must not hide the privacy line.
  act(() => { viewport.height = 799.75; viewport.dispatchEvent(new Event('resize')) })
  expect(screen.getByText('Edit record')).not.toHaveClass('sr-only')
  expect(dialog.style.bottom).toBe('')
  expect(dialog.style.maxHeight).toBe('')
})

it('keeps a focused textarea inside the scrolling body after keyboard resize and a full viewport pan', () => {
  const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 })
  vi.stubGlobal('visualViewport', viewport)
  vi.stubGlobal('innerHeight', 800)
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  render(<DialogShell open onOpenChange={vi.fn()} title="Help" description="Ask">
    <DialogBody><textarea aria-label="Question" /></DialogBody>
  </DialogShell>)
  const field = screen.getByRole('textbox')
  const body = field.parentElement!
  field.focus()
  vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 390, 240))
  vi.spyOn(field, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 380 - body.scrollTop, 300, 120))
  act(() => { viewport.height = 400; viewport.dispatchEvent(new Event('resize')) })
  expect(field.getBoundingClientRect().bottom).toBeLessThanOrEqual(340)
  expect(field.getBoundingClientRect().top).toBeGreaterThanOrEqual(100)
  act(() => { viewport.offsetTop = 400; viewport.dispatchEvent(new Event('scroll')) })
  expect(screen.getByRole('dialog').style.maxHeight).toBe('384px')
  expect(field).toHaveFocus()
})

describe('DialogContent keyboardPosition', () => {
  it('anchors full-screen dialogs to visualViewport offsetTop and caps height when keyboardPosition="top"', () => {
    const viewport = Object.assign(new EventTarget(), { height: 450, offsetTop: 12, scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    vi.stubGlobal('innerHeight', 800)
    render(
      <DialogRoot open>
        <DialogContent keyboardPosition="top" aria-describedby={undefined}>
          <DialogTitle>Full screen</DialogTitle>
        </DialogContent>
      </DialogRoot>,
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog.style.top).toBe('12px')
    expect(dialog.style.bottom).toBe('auto')
    expect(dialog.style.height).toBe('450px')
    expect(dialog.style.maxHeight).toBe('450px')
    act(() => {
      viewport.height = 800
      viewport.offsetTop = 0
      viewport.dispatchEvent(new Event('resize'))
    })
    expect(dialog.style.top).toBe('')
    expect(dialog.style.bottom).toBe('')
    expect(dialog.style.height).toBe('')
    expect(dialog.style.maxHeight).toBe('')
  })

  it('centers ordinary dialogs within the visible viewport by default', () => {
    const viewport = Object.assign(new EventTarget(), { height: 450, offsetTop: 12, scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    vi.stubGlobal('innerHeight', 800)
    render(
      <DialogRoot open>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Centered</DialogTitle>
        </DialogContent>
      </DialogRoot>,
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog.style.top).toBe('237px')
    expect(dialog.style.height).toBe('')
  })

  it('applies no keyboard inline style when keyboardPosition="none"', () => {
    const viewport = Object.assign(new EventTarget(), { height: 450, offsetTop: 12, scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    vi.stubGlobal('innerHeight', 800)
    render(
      <DialogRoot open>
        <DialogContent keyboardPosition="none" aria-describedby={undefined}>
          <DialogTitle>Unadjusted</DialogTitle>
        </DialogContent>
      </DialogRoot>,
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog.style.top).toBe('')
    expect(dialog.style.height).toBe('')
    expect(dialog.style.maxHeight).toBe('')
  })
})
