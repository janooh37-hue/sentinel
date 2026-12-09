import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useVisualViewportInset } from './useVisualViewportInset'

afterEach(() => vi.unstubAllGlobals())

it('tracks keyboard resize and pan, restores on close, and removes listeners', () => {
  const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 })
  vi.stubGlobal('visualViewport', viewport)
  vi.stubGlobal('innerHeight', 800)
  const remove = vi.spyOn(viewport, 'removeEventListener')
  const { result, rerender, unmount } = renderHook(({ active }) => useVisualViewportInset(active), { initialProps: { active: true } })
  expect(result.current).toEqual({ viewportHeight: 800, keyboardOffset: 0, offsetTop: 0 })
  act(() => { viewport.height = 450; viewport.dispatchEvent(new Event('resize')) })
  expect(result.current).toEqual({ viewportHeight: 450, keyboardOffset: 350, offsetTop: 0 })
  act(() => { viewport.offsetTop = 30.4; viewport.dispatchEvent(new Event('scroll')) })
  expect(result.current).toEqual({ viewportHeight: 450, keyboardOffset: 319.6, offsetTop: 30 })
  act(() => { viewport.offsetTop = -10; viewport.dispatchEvent(new Event('scroll')) })
  expect(result.current.offsetTop).toBe(0)
  act(() => { viewport.scale = 2; viewport.dispatchEvent(new Event('resize')) })
  expect(result.current).toEqual({ viewportHeight: null, keyboardOffset: 0, offsetTop: 0 })
  rerender({ active: false })
  expect(remove).toHaveBeenCalledWith('resize', expect.any(Function))
  expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function))
  expect(result.current).toEqual({ viewportHeight: null, keyboardOffset: 0, offsetTop: 0 })
  unmount()
})

it('leaves desktop browsers without visualViewport alone', () => {
  vi.stubGlobal('visualViewport', undefined)
  const { result } = renderHook(() => useVisualViewportInset(true))
  expect(result.current).toEqual({ viewportHeight: null, keyboardOffset: 0, offsetTop: 0 })
})
