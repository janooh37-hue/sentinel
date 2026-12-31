import { useRef, useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'

import { usePinchZoom } from './usePinchZoom'

function Paper(): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  const pinch = usePinchZoom({ scrollRef, scale, setScale, min: 1, max: 3 })
  return <div ref={scrollRef} {...pinch} data-testid="paper">{scale.toFixed(2)}</div>
}
const fingers = (gap: number) => ({ touches: [{ clientX: 100, clientY: 100 }, { clientX: 100 + gap, clientY: 100 }] })

it('zooms with two fingers within its limits, and leaves one finger to scroll', () => {
  render(<Paper />)
  const paper = screen.getByTestId('paper')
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
  // Midpoint moves from (150, 100) to (200, 140) while the distance doubles.
  fireEvent.touchStart(paper, fingers(100))
  fireEvent.touchMove(paper, { touches: [{ clientX: 100, clientY: 140 }, { clientX: 300, clientY: 140 }] })
  expect(paper.scrollLeft).toBeCloseTo(to)
  expect(paper.scrollTop).toBeCloseTo(60)
})
