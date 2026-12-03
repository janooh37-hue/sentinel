import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useHomeScreenIconNotice } from '@/lib/useHomeScreenIconNotice'

import { HomeScreenIconNotice } from './HomeScreenIconNotice'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15'
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'
const ACTIVITY_KEY = 'gssg.lastActivity'
const ICON_VERSION_KEY = 'gssg.home-screen-icon-version'

function platform({
  userAgent = IPHONE,
  legacyStandalone = false,
  displayStandalone = false,
  device = 'iPhone',
  touchPoints = 1,
} = {}) {
  vi.stubGlobal('navigator', { userAgent, standalone: legacyStandalone, platform: device, maxTouchPoints: touchPoints })
  vi.stubGlobal('matchMedia', vi.fn((media: string) => ({
    matches: displayStandalone && media === '(display-mode: standalone)',
  })))
}

function Notice() {
  const dismiss = useHomeScreenIconNotice()
  return dismiss ? <HomeScreenIconNotice onDismiss={dismiss} /> : null
}

function simulatePriorUse() {
  localStorage.setItem(ACTIVITY_KEY, '1760000000000')
}

const notice = () => screen.queryByRole('note')

describe('Home Screen icon notice', () => {
  beforeEach(() => {
    localStorage.clear()
    platform({ legacyStandalone: true })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('does not notify a fresh install on first launch or after it has been used', () => {
    const first = render(<Notice />)
    expect(notice()).not.toBeInTheDocument()
    first.unmount()

    simulatePriorUse()
    render(<Notice />)
    expect(notice()).not.toBeInTheDocument()
  })

  it('keeps showing the notice on a previously used install until it is dismissed', () => {
    simulatePriorUse()
    const first = render(<Notice />)
    expect(notice()).toBeVisible()
    first.unmount()

    render(<Notice />)
    expect(notice()).toBeVisible()
  })

  it.each(['Close', 'Done'])('does not repeat the notice after %s', (action) => {
    simulatePriorUse()
    const first = render(<Notice />)
    fireEvent.click(screen.getByRole('button', { name: action }))
    expect(notice()).not.toBeInTheDocument()
    first.unmount()

    render(<Notice />)
    expect(notice()).not.toBeInTheDocument()
  })

  it('shows the notice again when the marked version predates the current icon', () => {
    localStorage.setItem(ICON_VERSION_KEY, 'globe-1')
    render(<Notice />)
    expect(notice()).toBeVisible()
  })

  it('recognizes standalone on an iPad with a desktop user agent', () => {
    simulatePriorUse()
    platform({ userAgent: MAC, displayStandalone: true, device: 'MacIntel', touchPoints: 5 })
    render(<Notice />)
    expect(notice()).toBeVisible()
  })

  it.each([
    ['iOS browser tab', {}],
    ['desktop standalone app', { userAgent: MAC, displayStandalone: true, device: 'MacIntel', touchPoints: 0 }],
  ] as const)('does not notify or suppress a later standalone notice from a %s', (_label, config) => {
    simulatePriorUse()
    platform(config)
    const ineligible = render(<Notice />)
    expect(notice()).not.toBeInTheDocument()
    ineligible.unmount()

    platform({ legacyStandalone: true })
    render(<Notice />)
    expect(notice()).toBeVisible()
  })
})
