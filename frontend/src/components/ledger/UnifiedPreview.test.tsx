import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import i18n from '@/lib/i18n'

import { UnifiedPreview } from './UnifiedPreview'
import { PreviewError } from './previewFormats'
import { installDialogTestDom } from './previewTestDom'

let restoreDialog: () => void
beforeAll(() => { restoreDialog = installDialogTestDom() })
afterAll(() => { restoreDialog() })

function source(text: string): Blob {
  return Object.assign(new Blob([text]), { arrayBuffer: async () => new TextEncoder().encode(text).buffer })
}

describe('UnifiedPreview', () => {
  it('switches files when the attachment list selects another file in an open viewer', async () => {
    const files = ['First letter', 'Second letter'].map((text, id) => ({
      id, name: `${id}.txt`, size: source(text).size, load: async () => source(text),
    }))
    const onClose = vi.fn()
    const viewer = (startIndex: number, request?: object) => <UnifiedPreview inline files={files} startIndex={startIndex} request={request} onClose={onClose} />
    const { rerender } = render(viewer(0))
    expect(await screen.findByText('First letter')).toBeVisible()
    rerender(viewer(1))
    expect(await screen.findByText('Second letter')).toBeVisible()
    expect(screen.queryByText('First letter')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: i18n.t('ledger.viewer.previousFile') }))
    expect(await screen.findByText('First letter')).toBeVisible()
    // A second list click moves focus out of the inline dialog.
    const opener = render(<button>Open second</button>)
    await userEvent.click(opener.getByText('Open second'))
    rerender(viewer(1, { index: 1 }))
    expect(await screen.findByText('Second letter')).toBeVisible()
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('ignores a stale load and records each successful deliberate file activation separately', async () => {
    let finishFirst: (blob: Blob) => void = () => { throw new Error('First load not started') }
    let firstSignal: AbortSignal | undefined
    const firstFile = source('Original first file')
    const secondFile = source('Second file with distinct content')
    const first = vi.fn()
    const second = vi.fn()
    // The slow first activation ignores abort, like Blob readers unable to
    // cancel a pending decode. Reopening produces a separate successful read.
    const loadFirst = vi.fn<(signal?: AbortSignal) => Promise<Blob>>()
      .mockImplementationOnce((signal) => {
        firstSignal = signal
        return new Promise<Blob>((resolve) => { finishFirst = resolve })
      }).mockResolvedValue(firstFile)

    render(<UnifiedPreview onClose={() => undefined} startIndex={0} files={[
      { id: 1, name: 'first.txt', size: firstFile.size, load: loadFirst, onEvent: first },
      { id: 2, name: 'second.txt', size: secondFile.size, load: async () => secondFile, onEvent: second },
    ]} />)
    await waitFor(() => expect(firstSignal).toBeDefined())
    await userEvent.click(screen.getByRole('button', { name: i18n.t('ledger.viewer.nextFile') }))
    expect(await screen.findByText('Second file with distinct content')).toBeVisible()
    expect(firstSignal?.aborted).toBe(true)
    await act(async () => { finishFirst(firstFile) })
    expect(screen.queryByText('Original first file')).not.toBeInTheDocument()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledExactlyOnceWith('preview')

    await userEvent.click(screen.getByRole('button', { name: i18n.t('ledger.viewer.previousFile') }))
    expect(await screen.findByText('Original first file')).toBeVisible()
    expect(first).toHaveBeenCalledExactlyOnceWith('preview')
    await userEvent.click(screen.getByRole('button', { name: i18n.t('ledger.viewer.nextFile') }))
    expect(await screen.findByText('Second file with distinct content')).toBeVisible()
    expect(second.mock.calls).toEqual([['preview'], ['preview']])
  })

  it('removes a displayed attachment and its original download control after a confirmed denial', async () => {
    const file = source('Content that was visible before recall')
    const checkAccess = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new PreviewError('access'))
    render(<UnifiedPreview onClose={() => undefined} startIndex={0} files={[
      { name: 'restricted-after-recall.txt', size: file.size, load: async () => file, checkAccess },
    ]} />)
    expect(await screen.findByText('Content that was visible before recall')).toBeVisible()
    fireEvent(window, new Event('focus'))
    expect(await screen.findByText(i18n.t('ledger.viewer.error.access'))).toBeVisible()
    expect(screen.queryByText('Content that was visible before recall')).not.toBeInTheDocument()
    expect(screen.queryByText('restricted-after-recall.txt')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: i18n.t('ledger.viewer.downloadOriginal') })).not.toBeInTheDocument()
  })
})
