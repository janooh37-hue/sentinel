import { render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IntakeDialog } from './intakeDialog'

afterEach(() => vi.unstubAllGlobals())

function stubMobileKeyboard(belowSm: boolean) {
  const viewport = Object.assign(new EventTarget(), { height: 450, offsetTop: 12, scale: 1 })
  vi.stubGlobal('visualViewport', viewport)
  vi.stubGlobal('innerHeight', 800)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: belowSm && query === '(max-width: 639px)',
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
}

describe('IntakeDialog keyboard positioning', () => {
  it('anchors to visualViewport top and caps height on mobile (<640px)', () => {
    stubMobileKeyboard(true)
    render(
      <IntakeDialog
        open
        title="Add item"
        description="Intake form"
        dirty={false}
        discardTitle="Discard?"
        onDismiss={vi.fn()}
        returnFocusRef={createRef()}
      >
        <input aria-label="Item name" />
      </IntakeDialog>,
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog.style.top).toBe('12px')
    expect(dialog.style.bottom).toBe('auto')
    expect(dialog.style.height).toBe('450px')
    expect(dialog.style.maxHeight).toBe('450px')
  })

  it('keeps centered keyboard positioning at sm+ (>=640px)', () => {
    stubMobileKeyboard(false)
    render(
      <IntakeDialog
        open
        title="Add item"
        description="Intake form"
        dirty={false}
        discardTitle="Discard?"
        onDismiss={vi.fn()}
        returnFocusRef={createRef()}
      >
        <input aria-label="Item name" />
      </IntakeDialog>,
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog.style.top).toBe('237px')
    expect(dialog.style.height).toBe('')
  })
})
