import { useState } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { FormProvider, useForm, useWatch } from 'react-hook-form'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getEmployeeSignature: vi.fn(),
      listSubmitters: vi.fn(),
      uploadSignature: vi.fn(),
    },
  }
})
type PanelProps = { onUse: (dataUrl: string, saveToProfile: boolean) => void | Promise<void> }
const panel: { props: PanelProps | null } = { props: null }
vi.mock('@/components/signature/SignatureDrawPanel', () => ({
  SignatureDrawPanel: (props: PanelProps) => {
    panel.props = props
    return <div data-testid="draw-panel" />
  },
}))

import { api } from '@/lib/api'
import { EmployeeSignatureCard } from './EmployeeSignatureCard'

const SUBMITTER_SIG = 'data:image/png;base64,AAAA'

function Host({
  submitterId,
  hasCompanion = false,
  employeeId = 'G1',
}: {
  submitterId?: string
  hasCompanion?: boolean
  employeeId?: string
}): React.JSX.Element {
  const methods = useForm<Record<string, unknown>>({
    defaultValues: submitterId ? { submitter_id: submitterId } : {},
  })
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  )
  const sig = useWatch({ control: methods.control, name: 'employee_sig_path' }) as unknown
  const embed = useWatch({ control: methods.control, name: 'hand_sign_employee' }) as unknown
  return (
    <QueryClientProvider client={client}>
      <FormProvider {...methods}>
        <EmployeeSignatureCard
          name="employee_sig_path"
          embedName="hand_sign_employee"
          employeeId={employeeId}
          hasCompanion={hasCompanion}
        />
        <output data-testid="form-values">
          {JSON.stringify({ sig: sig ?? null, embed: embed ?? null })}
        </output>
      </FormProvider>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  // The applicant (G1) has no signature on file; the submitter's employee (G2) does.
  vi.mocked(api.getEmployeeSignature).mockImplementation(async (id: string) =>
    id === 'G2' ? ({ dataUrl: SUBMITTER_SIG, updatedAt: null } as never) : null,
  )
  vi.mocked(api.listSubmitters).mockResolvedValue([
    { id: 7, name: 'Front Desk', employee_id: 'G2', stored_sig_path: null },
  ] as never)
})

describe('EmployeeSignatureCard with a submitter', () => {
  it('lets the submitter sign for an employee with no signature and no embed tick', async () => {
    render(<Host submitterId="7" />)
    expect(await screen.findByText('Submitter signs for the employee')).toBeInTheDocument()
    expect(await screen.findByRole('img', { name: 'Submitter signs for the employee' })).toHaveAttribute(
      'src',
      SUBMITTER_SIG,
    )
    expect(screen.queryByTestId('draw-panel')).not.toBeInTheDocument()
    expect(screen.queryByText('No signature on file')).not.toBeInTheDocument()
  })

  it('keeps the employee controls for the companion page', async () => {
    render(<Host submitterId="7" hasCompanion />)
    expect(await screen.findByText('Submitter signs for the employee')).toBeInTheDocument()
    expect(await screen.findByTestId('draw-panel')).toBeInTheDocument()
    expect(
      screen.getByText('The signature below applies to the undertaking (page 2).'),
    ).toBeInTheDocument()
  })
})

describe('EmployeeSignatureCard without a submitter', () => {
  it("offers the employee's own signature", async () => {
    render(<Host />)
    expect(await screen.findByTestId('draw-panel')).toBeInTheDocument()
    expect(screen.queryByText('Submitter signs for the employee')).not.toBeInTheDocument()
  })
})

describe('EmployeeSignatureCard saving to the profile', () => {
  it("does not put the previous employee's signature on the newly selected employee", async () => {
    // `lib: ES2023` predates `Promise.withResolvers` — hence the executor.
    let finishUpload: () => void = () => {}
    vi.mocked(api.uploadSignature).mockReturnValue(
      new Promise<never>((resolve) => {
        finishUpload = () => resolve(undefined as never)
      }),
    )
    // G3 has a saved signature, so once its state settles the card shows the
    // saved one with a Replace… action and embed pre-ticked.
    vi.mocked(api.getEmployeeSignature).mockImplementation(async (id: string) =>
      id === 'G3' ? ({ dataUrl: 'data:image/png;base64,G3G3', updatedAt: null } as never) : null,
    )
    const { rerender } = render(<Host employeeId="G1" />)
    await screen.findByTestId('draw-panel')

    let saving: void | Promise<void> = undefined
    act(() => {
      saving = panel.props?.onUse('data:image/png;base64,AAAA', true)
    })
    await waitFor(() => expect(api.uploadSignature).toHaveBeenCalledWith('G1', expect.objectContaining({ type: 'image/png', size: 3 })))

    rerender(<Host employeeId="G3" />)
    expect(await screen.findByRole('button', { name: 'Replace…' })).toBeInTheDocument()
    await act(async () => {
      finishUpload()
      await saving
    })

    expect(JSON.parse(screen.getByTestId('form-values').textContent ?? '{}')).toEqual({
      sig: null,
      embed: true,
    })
  })

  it('keeps a newer form-only signature when an earlier profile upload finishes late', async () => {
    let finishUpload: () => void = () => {}
    vi.mocked(api.uploadSignature).mockReturnValue(
      new Promise<never>((resolve) => {
        finishUpload = () => resolve(undefined as never)
      }),
    )
    render(<Host employeeId="G1" />)
    await screen.findByTestId('draw-panel')
    const onUse = panel.props?.onUse

    let saving: void | Promise<void> = undefined
    act(() => {
      saving = onUse?.('data:image/png;base64,AAAA', true)
    })
    await waitFor(() => expect(api.uploadSignature).toHaveBeenCalledWith('G1', expect.objectContaining({ type: 'image/png', size: 3 })))
    act(() => {
      void onUse?.('data:image/png;base64,BBBB', false)
    })
    await act(async () => {
      finishUpload()
      await saving
    })

    expect(JSON.parse(screen.getByTestId('form-values').textContent ?? '{}')).toEqual({
      sig: 'data:image/png;base64,BBBB',
      embed: true,
    })
  })
})
