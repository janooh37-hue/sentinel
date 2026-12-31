import { useRef, useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { usePinchZoom } from './usePinchZoom'

function Paper(): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  const pinch = usePinchZoom({ scrollRef, scale, setScale, min: 1, max: 3 })
  return <div ref={scrollRef} {...pinch} data-testid="paper"><div data-pdf-pages><div data-pdf-page="1">{scale.toFixed(2)}</div></div></div>
}
const fingers = (gap: number) => ({ touches: [{ clientX: 100, clientY: 100 }, { clientX: 100 + gap, clientY: 100 }] })

it('zooms with two fingers within its limits, and leaves one finger to scroll', () => {
  render(<Paper />)
  const paper = screen.getByTestId('paper')
  vi.spyOn(paper.querySelector('[data-pdf-page]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600))
  fireEvent.touchStart(paper, { touches: [{ clientX: 100, clientY: 100 }] })
  fireEvent.touchMove(paper, { touches: [{ clientX: 180, clientY: 100 }] })
  expect(paper).toHaveTextContent('1.00')

  fireEvent.touchStart(paper, fingers(100))
  fireEvent.touchMove(paper, fingers(200))
  expect(paper).toHaveTextContent('2.00')
  fireEvent.touchMove(paper, fingers(900))
  expect(paper).toHaveTextContent('3.00')
  fireEvent.touchMove(paper, fingers(10))
  expect(paper).toHaveTextContent('1.00')

  fireEvent.touchEnd(paper, { touches: [{ clientX: 100, clientY: 100 }] })
  fireEvent.touchMove(paper, fingers(300))
  expect(paper).toHaveTextContent('1.00')
})

// 400 px of an 800 px page, at its left edge. Right to left, that edge is the far end of the scroll.
it.each([['ltr', 0, 100], ['rtl', -400, -1100]] as const)('keeps the original paper point under a moving pinch, %s', (direction, from, to) => {
  render(<div style={{ direction }}><Paper /></div>)
  const paper = screen.getByTestId('paper')
  Object.defineProperties(paper, {
    clientWidth: { value: 400 },
    scrollWidth: { get: () => 800 * Number(paper.textContent) },
    scrollLeft: { value: from, writable: true },
    scrollHeight: { get: () => 1000 * Number(paper.textContent) },
  })
  vi.spyOn(paper.querySelector('[data-pdf-page]')!, 'getBoundingClientRect').mockImplementation(() => {
    const offset = direction === 'rtl' ? paper.scrollWidth - paper.clientWidth : 0
    return new DOMRect(-offset - paper.scrollLeft, -paper.scrollTop, paper.scrollWidth, paper.scrollHeight)
  })
  // Midpoint moves from (150, 100) to (200, 140) while the distance doubles.
  fireEvent.touchStart(paper, fingers(100))
  fireEvent.touchMove(paper, { touches: [{ clientX: 100, clientY: 140 }, { clientX: 300, clientY: 140 }] })
  expect(paper.scrollLeft).toBeCloseTo(to)
  expect(paper.scrollTop).toBeCloseTo(60)
})

it('anchors a short page to its own bounds, not the empty space below it', () => {
  render(<Paper />)
  const paper = screen.getByTestId('paper')
  const height = () => 600 * Number(paper.textContent)
  Object.defineProperties(paper, {
    scrollHeight: { get: () => Math.max(800, height() + 20) },
    scrollWidth: { get: () => 400 * Number(paper.textContent) },
  })
  vi.spyOn(paper.querySelector('[data-pdf-page]')!, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 10 - paper.scrollTop, paper.scrollWidth, height()),
  )
  fireEvent.touchStart(paper, fingers(100))
  fireEvent.touchMove(paper, fingers(200))
  // The point 90px down the paper is now 180px down, with the same 10px margin.
  expect(paper.scrollTop).toBeCloseTo(90)
})

it('pans at the zoom limit and keeps fixed gaps out of the second page anchor', () => {
  render(<Paper />)
  const paper = screen.getByTestId('paper')
  const height = () => 600 * Number(paper.textContent)
  const first = paper.querySelector('[data-pdf-page]')!
  const second = document.createElement('div')
  second.dataset.pdfPage = '2'
  first.after(second)
  Object.defineProperties(paper, {
    scrollHeight: { get: () => height() * 2 + 12 },
    scrollWidth: { get: () => 400 * Number(paper.textContent) },
  })
  paper.scrollTop = 612
  vi.spyOn(first, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -paper.scrollTop, paper.scrollWidth, height()))
  vi.spyOn(second, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, height() + 12 - paper.scrollTop, paper.scrollWidth, height()))
  fireEvent.touchStart(paper, fingers(100))
  fireEvent.touchMove(paper, fingers(300))
  const atLimit = paper.scrollTop
  fireEvent.touchMove(paper, { touches: [{ clientX: 100, clientY: 0 }, { clientX: 400, clientY: 0 }] })
  expect(paper.scrollTop).toBeCloseTo(atLimit + 100)
  expect(atLimit).toBeCloseTo(2012)
})
