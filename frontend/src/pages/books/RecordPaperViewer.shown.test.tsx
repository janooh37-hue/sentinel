import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

import RecordPaperViewer from './RecordPaperViewer'

const { leasePdfUrl, pages } = vi.hoisted(() => ({
  leasePdfUrl: vi.fn(),
  pages: { current: null as null | { onPainted?: () => void; onError?: (error: unknown) => void } },
}))
vi.mock('@/lib/pdfDocCache', () => ({ leasePdfUrl }))
vi.mock('@/components/books/PdfPages', () => ({
  PdfPages: (props: NonNullable<typeof pages.current>) => { pages.current = props; return <div data-testid="pages" /> },
}))

beforeEach(() => {
  pages.current = null
  vi.stubGlobal('ResizeObserver', class {
    private readonly tell: (entries: unknown[]) => void
    constructor(tell: (entries: unknown[]) => void) { this.tell = tell }
    observe(): void { this.tell([{ contentRect: { width: 600 } }]) }
    unobserve(): void {}
    disconnect(): void {}
  })
})

it('calls a PDF shown once its pages are drawn, not when the file has only opened', async () => {
  leasePdfUrl.mockResolvedValue({ doc: { numPages: 3 }, release: vi.fn() })
  const onPaperShown = vi.fn()
  render(<RecordPaperViewer mode="dialog" selectedKey="generated" onSelectKey={() => undefined} onPaperShown={onPaperShown}
    papers={[{ kind: 'generated', url: '/paper.pdf', downloadUrl: '/paper.pdf', filename: 'paper.pdf', isPdf: true }]} />)
  await waitFor(() => expect(pages.current).not.toBeNull())
  expect(onPaperShown).not.toHaveBeenCalled()

  act(() => pages.current!.onPainted!())
  expect(onPaperShown).toHaveBeenLastCalledWith('/paper.pdf', true)
  act(() => pages.current!.onError!(new Error('canvas')))
  expect(onPaperShown).toHaveBeenLastCalledWith('/paper.pdf', false)
})

it('says so when the file cannot be opened', async () => {
  leasePdfUrl.mockRejectedValue(new Error('503'))
  const onPaperShown = vi.fn()
  render(<RecordPaperViewer mode="dialog" selectedKey="generated" onSelectKey={() => undefined} onPaperShown={onPaperShown}
    papers={[{ kind: 'generated', url: '/paper.pdf', downloadUrl: '/paper.pdf', filename: 'paper.pdf', isPdf: true }]} />)
  await waitFor(() => expect(onPaperShown).toHaveBeenCalledExactlyOnceWith('/paper.pdf', false))
})
