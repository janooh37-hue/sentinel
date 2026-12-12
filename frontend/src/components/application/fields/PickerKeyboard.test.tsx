import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider, useForm } from 'react-hook-form'
import { expect, it, vi } from 'vitest'

import { RecipientPickerField } from './RecipientPickerField'
import { MultiRecipientPickerField } from './MultiRecipientPickerField'
import { ViolationComboField } from './ViolationComboField'

vi.mock('@/lib/api', () => ({
  api: { listRecipients: async () => [{ id: 4, name: 'Office' }, { id: 7, name: 'Operations' }] },
}))
vi.mock('@/components/shell/CapabilityGate', () => ({ CapabilityGate: () => null }))
vi.mock('../RecipientManagerDialog', () => ({ RecipientManagerDialog: () => null }))

function PickerForm({ submit }: { submit: () => void }) {
  const form = useForm()
  return (
    <FormProvider {...form}>
      <form onSubmit={(event) => { event.preventDefault(); submit() }}>
        <RecipientPickerField name="recipient_id" label_en="To" label_ar="إلى" />
        <MultiRecipientPickerField name="cc" label_en="CC" label_ar="نسخة" />
        <ViolationComboField name="violations" label_en="Violations" label_ar="المخالفات" />
        <button type="submit">Save</button>
      </form>
    </FormProvider>
  )
}

it('chooses existing recipients and custom entries without submitting or reaching hidden creation actions', async () => {
  const user = userEvent.setup()
  const submit = vi.fn()
  render(<QueryClientProvider client={new QueryClient()}><PickerForm submit={submit} /></QueryClientProvider>)
  const to = screen.getByRole('combobox', { name: 'To' })
  await user.click(to)
  await screen.findByRole('option', { name: 'Office' })
  await user.keyboard('{ArrowUp}{Enter}')
  expect(to).toHaveValue('Operations')
  const cc = screen.getByRole('combobox', { name: 'CC' })
  await user.click(cc)
  await user.keyboard('{ArrowDown}{Enter}Unknown{ArrowDown}{Enter}{Escape}')
  expect(cc).toHaveAttribute('aria-expanded', 'false')
  expect(screen.getByText('Office')).toBeVisible()
  await user.click(screen.getByRole('combobox', { name: 'Violations' }))
  await user.keyboard('Custom reason{Enter}{Escape}')
  expect(screen.getByText('Custom reason')).toBeVisible()
  expect(submit).not.toHaveBeenCalled()
})
