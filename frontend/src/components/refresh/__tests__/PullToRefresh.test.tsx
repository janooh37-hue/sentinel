import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { PullToRefresh } from '../PullToRefresh'

function renderWrapped() {
  const qc = new QueryClient()
  return render(
    <QueryClientProvider client={qc}>
      <PullToRefresh>
        <div style={{ height: 2000 }}>content</div>
      </PullToRefresh>
    </QueryClientProvider>,
  )
}

describe('PullToRefresh', () => {
  it('renders its children', () => {
    renderWrapped()
    expect(screen.getByText('content')).toBeInTheDocument()
  })
  it('exposes a scroll container with overscroll containment', () => {
    const { container } = renderWrapped()
    const scroller = container.querySelector('[data-ptr-scroller]') as HTMLElement
    expect(scroller).not.toBeNull()
    expect(scroller.className).toMatch(/overscroll-y-contain/)
  })
})


describe('touch gestures', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  function setup(reducedMotion = false) {
    vi.useFakeTimers()
    vi.spyOn(performance, 'now').mockReturnValue(1000)
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' || (reducedMotion && query === '(prefers-reduced-motion: reduce)') }))
    const view = renderWrapped()
    const scroller = view.container.querySelector('[data-ptr-scroller]') as HTMLElement
    fireEvent.touchStart(scroller, { touches: [{ clientX: 0, clientY: 0 }] })
    fireEvent.touchMove(scroller, { touches: [{ clientX: 0, clientY: 250 }] })
    expect(scroller.style.transform).not.toBe('translateY(0px)')
    return scroller
  }

  it('clears the offset and pending arm timer on touchcancel without refreshing', () => {
    const scroller = setup()
    fireEvent.touchCancel(window)
    expect(scroller.style.transform).toBe('translateY(0px)')
    act(() => { vi.advanceTimersByTime(1000) })
    fireEvent.touchEnd(window)
    expect(scroller.style.transform).toBe('translateY(0px)')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('settles immediately without a spring when reduced motion is enabled', () => {
    const scroller = setup(true)
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    fireEvent.touchEnd(window)
    expect(scroller.style.transform).toBe('translateY(0px)')
    expect(raf).not.toHaveBeenCalled()
  })
})
