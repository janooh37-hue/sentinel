import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { useIsMobile } from './useIsMobile'

afterEach(() => vi.unstubAllGlobals())

it('keeps the screen layout while the paper is narrower than the breakpoint', () => {
  const matching = new Set<string>()
  const media = new EventTarget()
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return matching.has(query) },
    addEventListener: media.addEventListener.bind(media),
    removeEventListener: media.removeEventListener.bind(media),
  }))
  const { result } = renderHook(() => useIsMobile())
  const narrow = '(max-width: 767px)'

  matching.add('print').add(narrow)
  act(() => { media.dispatchEvent(new Event('change')) })
  expect(result.current).toBe(false)

  matching.delete('print')
  act(() => { media.dispatchEvent(new Event('change')) })
  expect(result.current).toBe(true)
})
