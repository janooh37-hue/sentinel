import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@/lib/i18n'

import { FeedbackImagePicker, FeedbackImages } from './FeedbackImages'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8Z8AAAAASUVORK5CYII='
const JPEG_BLOB = new Blob([Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)], { type: 'image/jpeg' })
const PREVIEW = 'data:image/jpeg;base64,/9j/2Q=='

function localFile(bytes: Uint8Array<ArrayBuffer>): File {
  const file = new File([bytes], 'screenshot.png', { type: 'image/png' })
  // jsdom's File predates arrayBuffer; the browser implementation reads the same bytes.
  Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.resolve(bytes.buffer) })
  return file
}

function photo(): File {
  return localFile(Uint8Array.from(atob(PNG), (char) => char.charCodeAt(0)))
}

function inputIn(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[type=file]')
  if (!input) throw new Error('Expected a file picker')
  return input
}

function browserImages() {
  const decode = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const createObjectURL = vi.fn(() => 'blob:local-feedback-file')
  const revokeObjectURL = vi.fn()
  const NativeImage = window.Image
  vi.stubGlobal('Image', function () {
    return Object.assign(new NativeImage(), { decode })
  })
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = createObjectURL
    static revokeObjectURL = revokeObjectURL
  })
  vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(3000)
  vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(2400)
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
    fillRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D)
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => callback(JPEG_BLOB))
  return { createObjectURL, decode, drawImage, encode, revokeObjectURL }
}

function Form({ send }: { send: (images: string[]) => void }): React.JSX.Element {
  const [images, setImages] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  return (
    <form onSubmit={(event) => { event.preventDefault(); send(images) }}>
      <FeedbackImagePicker images={images} onChange={setImages} onBusyChange={setBusy} />
      <button type="submit" disabled={busy}>Send feedback</button>
    </form>
  )
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await i18n.changeLanguage('en')
})

describe('feedback image picker', () => {
  it('keeps the form busy until the private previews are approved, then sends only the resized JPEG', async () => {
    const user = userEvent.setup()
    const { drawImage, encode, revokeObjectURL } = browserImages()
    const oversizedJpeg = new Blob([new Uint8Array(2 * 1024 * 1024 + 1)], { type: 'image/jpeg' })
    encode.mockImplementationOnce((callback) => callback(oversizedJpeg))
    const send = vi.fn()
    const { container } = render(<Form send={send} />)
    const submit = screen.getByRole('button', { name: 'Send feedback' })

    await user.upload(inputIn(container), photo())
    const attach = await screen.findByRole('button', { name: i18n.t('feedback.images.attach') })
    expect(submit).toBeDisabled()
    expect(attach).toBeDisabled()
    expect(send).not.toHaveBeenCalled()
    expect(drawImage).toHaveBeenNthCalledWith(1, expect.any(HTMLImageElement), 0, 0, 1600, 1280)
    expect(drawImage).toHaveBeenNthCalledWith(2, expect.any(HTMLImageElement), 0, 0, 1200, 960)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-feedback-file')

    await user.click(screen.getByRole('checkbox', { name: i18n.t('feedback.images.privacy') }))
    await user.click(attach)
    await user.click(submit)
    expect(send).toHaveBeenLastCalledWith([PREVIEW])

    await user.click(screen.getByRole('button', { name: i18n.t('feedback.images.remove', { number: 1 }) }))
    await user.click(submit)
    expect(send).toHaveBeenLastCalledWith([])
  })

  it('rejects a mislabeled file without decoding it and permits discarding a new preview', async () => {
    const user = userEvent.setup()
    const { decode } = browserImages()
    const send = vi.fn()
    const { container } = render(<Form send={send} />)
    const input = inputIn(container)
    await user.upload(input, localFile(new TextEncoder().encode('<svg/>')))
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('feedback.images.invalid'))
    expect(decode).not.toHaveBeenCalled()

    await user.upload(input, photo())
    await user.click(await screen.findByRole('button', { name: i18n.t('feedback.images.remove', { number: 1 }) }))
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Send feedback' }))
    expect(send).toHaveBeenCalledWith([])
  })

  it('rejects an over-limit selection without preparing a partial batch', async () => {
    const user = userEvent.setup()
    const { createObjectURL } = browserImages()
    const { container } = render(<Form send={vi.fn()} />)
    await user.upload(inputIn(container), [photo(), photo(), photo()])
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('feedback.images.limit'))
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Send feedback' })).toBeEnabled()
  })

  it('releases the processing lock on dismiss and never attaches a late decode', async () => {
    const { decode, revokeObjectURL } = browserImages()
    let resolveDecode!: () => void
    // The app targets ES2023, which predates Promise.withResolvers.
    decode.mockReturnValueOnce(new Promise((resolve) => { resolveDecode = resolve }))
    const onChange = vi.fn()
    const onBusyChange = vi.fn()
    const { container, unmount } = render(<FeedbackImagePicker images={[]} onChange={onChange} onBusyChange={onBusyChange} />)
    fireEvent.change(inputIn(container), { target: { files: [photo()] } })
    expect(screen.getByRole('status')).toBeInTheDocument()
    await waitFor(() => expect(decode).toHaveBeenCalledOnce())
    expect(onBusyChange.mock.calls).toEqual([[true]])
    unmount()
    expect(onBusyChange.mock.calls).toEqual([[true], [false]])

    await act(async () => resolveDecode())
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-feedback-file')
    expect(onChange).not.toHaveBeenCalled()
  })
})

it('opens a bilingual keyboard-accessible viewer that never loads a remote image', async () => {
  const user = userEvent.setup()
  await i18n.changeLanguage('ar')
  render(<FeedbackImages images={[PREVIEW, 'https://example.invalid/private.jpg']} />)
  const thumbnail = screen.getByRole('button', { name: i18n.t('feedback.images.view', { number: 1 }) })
  expect(screen.getAllByRole('button')).toEqual([thumbnail])
  thumbnail.focus()
  await user.keyboard('{Enter}')
  const label = i18n.t('feedback.images.image', { number: 1 })
  const dialog = screen.getByRole('dialog', { name: label })
  expect(dialog).toHaveAttribute('dir', 'rtl')
  expect(within(dialog).getByRole('img', { name: label })).toHaveAttribute('src', PREVIEW)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(thumbnail).toHaveFocus())
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
