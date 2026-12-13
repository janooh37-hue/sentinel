import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useImperativeHandle, useRef, type Ref } from 'react'
import { FormProvider, useForm } from 'react-hook-form'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { SignatureField } from './SignatureField'

const syntheticPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kHtQAAAAASUVORK5CYII='

type PadHandle = {
  clear(): void
  isEmpty(): boolean
  getCanvas(): { toDataURL(): string }
}

vi.mock('react-signature-canvas', () => ({
  default: function SyntheticPad({ ref }: { ref: Ref<PadHandle> }) {
    const hasInk = useRef(false)
    useImperativeHandle(ref, () => ({
      clear: () => { hasInk.current = false },
      isEmpty: () => !hasInk.current,
      getCanvas: () => ({ toDataURL: () => syntheticPng }),
    }))
    return <button type="button" onClick={() => { hasInk.current = true }}>Draw test stroke</button>
  },
}))

function Form() {
  const methods = useForm()
  return (
    <FormProvider {...methods}>
      <SignatureField name="signature_path" label_en="Signature" label_ar="التوقيع" />
    </FormProvider>
  )
}

function renderField(signatureOnFile: string | null) {
  const client = new QueryClient()
  client.setQueryData(['signatures', 'me'], signatureOnFile)
  const user = userEvent.setup()
  render(<QueryClientProvider client={client}><Form /></QueryClientProvider>)
  return user
}

beforeEach(() => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(230)
  vi.spyOn(api, 'getSavedSignature').mockResolvedValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SignatureField', () => {
  it('saves only a drawn signature and removes it on Clear', async () => {
    const user = renderField(null)
    const save = screen.getByRole('button', { name: 'Save signature' })
    await user.click(save)
    expect(screen.queryByText('Signature saved')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Draw test stroke' }))
    await user.click(save)
    expect(screen.getByText('Signature saved')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Clear' }))
    await user.click(save)
    expect(screen.queryByText('Signature saved')).not.toBeInTheDocument()
  })

  it('opens an empty drawing area when replacing a signature on file', async () => {
    const user = renderField(syntheticPng)
    expect(screen.getByRole('img', { name: 'Your signature on file' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Replace' }))
    await user.click(screen.getByRole('button', { name: 'Save signature' }))

    expect(screen.queryByRole('img', { name: 'Your signature on file' })).not.toBeInTheDocument()
    expect(screen.queryByText('Signature saved')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Draw test stroke' }))
    await user.click(screen.getByRole('button', { name: 'Save signature' }))
    expect(screen.getByText('Signature saved')).toBeVisible()
  })
})
