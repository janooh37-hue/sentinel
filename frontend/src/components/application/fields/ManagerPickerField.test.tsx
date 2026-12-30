import { zodResolver } from '@hookform/resolvers/zod'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider, useForm } from 'react-hook-form'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { buildZodSchema } from '@/lib/applicationFormSchema'
import en from '@/locales/en.json'
import { ManagerPickerField } from './ManagerPickerField'

const FIELD = { id: 'manager_id', type: 'manager_picker', label_en: 'Signing manager', label_ar: 'المدير', required: true }

function Host({ managerId, branchManagersOnly, onSubmit }: { managerId: number; branchManagersOnly?: boolean; onSubmit: (values: unknown) => void }): React.JSX.Element {
  const form = useForm<Record<string, unknown>>({
    resolver: zodResolver(buildZodSchema([FIELD] as never, ((key: string) => key) as never)) as never,
    defaultValues: { manager_id: managerId },
  })
  return (
    <FormProvider {...form}>
      <form onSubmit={(event) => void form.handleSubmit(onSubmit)(event)}>
        <ManagerPickerField name="manager_id" label_en="Signing manager" label_ar="المدير" required branchManagersOnly={branchManagersOnly} />
        <button type="submit">Save</button>
      </form>
    </FormProvider>
  )
}

function open(managerId: number, branchManagersOnly?: boolean): ReturnType<typeof vi.fn> {
  const onSubmit = vi.fn()
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Host managerId={managerId} branchManagersOnly={branchManagersOnly} onSubmit={onSubmit} />
    </QueryClientProvider>,
  )
  return onSubmit
}

describe('ManagerPickerField', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each([
    ['no longer signs', 4, false],
    ['is not a branch manager, on a paper one signs', 5, true],
  ])('asks again when the manager filled in earlier %s', async (_, managerId, branchManagersOnly) => {
    vi.spyOn(api, 'listManagers').mockResolvedValue([
      { id: 5, name_en: 'Active Manager', active: true, is_branch_manager: false },
      { id: 6, name_en: 'Branch Manager', active: true, is_branch_manager: true },
    ] as never)
    const onSubmit = open(managerId, branchManagersOnly)
    expect(await screen.findByText(en.application.signerDropped)).toBeVisible()
    expect(screen.queryByRole('button', { name: en.application.clearManager })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toBeVisible()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('takes the error away as soon as a manager is chosen after a refused submit', async () => {
    vi.spyOn(api, 'listManagers').mockResolvedValue([{ id: 5, name_en: 'Active Manager', active: true }] as never)
    const onSubmit = open(4)
    await screen.findByText(en.application.signerDropped)
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('application.validation.required')).toBeVisible()

    await userEvent.click(screen.getByRole('combobox'))
    await userEvent.click(screen.getByRole('option', { name: 'Active Manager' }))

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    await userEvent.click(screen.getByRole('button', { name: en.application.clearManager }))
    expect(await screen.findByText('application.validation.required')).toBeVisible()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it.each(['listed', 'list not loaded'])('keeps a manager filled in earlier: %s', async (state) => {
    const list = vi.spyOn(api, 'listManagers')
    if (state === 'listed') list.mockResolvedValue([{ id: 5, name_en: 'Active Manager', active: true }] as never)
    else list.mockRejectedValue(new Error('offline'))
    const onSubmit = open(5)
    await (state === 'listed' ? screen.findByDisplayValue('Active Manager') : screen.findByText(en.application.pickerLoadError))

    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0]![0]).toEqual({ manager_id: 5 })
  })
})
