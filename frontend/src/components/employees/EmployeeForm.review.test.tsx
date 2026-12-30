import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'

import { EmployeeForm } from './EmployeeForm'

const initial = {
  id: 'G3190',
  name_en: 'ABDULLA ALABRI',
  status: 'Active' as const,
  department: 'Operations',
}

describe('EmployeeForm review', () => {
  it('disables unchanged edits and restores a changed field with Undo', async () => {
    render(<EmployeeForm mode="edit" initial={initial} onSubmit={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument()

    fireEvent.change(document.getElementById('department')!, { target: { value: 'Administration' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    await userEvent.click(screen.getByRole('button', { name: /^Undo/ }))
    expect(document.getElementById('department')).toHaveValue('Operations')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('reviews trimmed submitted values, keeps edits, and saves only after confirmation', async () => {
    const onSubmit = vi.fn()
    render(<EmployeeForm mode="edit" initial={initial} onSubmit={onSubmit} />)
    fireEvent.change(document.getElementById('department')!, { target: { value: '  Administration  ' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    const review = await screen.findByRole('region', { name: 'Review changes before saving' })
    expect(onSubmit).not.toHaveBeenCalled()
    const row = within(review).getByRole('row', { name: /Operations Administration/ })
    expect(within(row).getByText('Administration')).toHaveTextContent(/^Administration$/)

    await userEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.queryByRole('region', { name: 'Review changes before saving' })).not.toBeInTheDocument()
    expect(document.getElementById('department')).toHaveValue('  Administration  ')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ department: 'Administration' })
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('effective_date')
  })

  it('requires a fresh valid review after editing a reviewed value', async () => {
    const onSubmit = vi.fn()
    render(<EmployeeForm mode="edit" initial={initial} onSubmit={onSubmit} />)
    fireEvent.change(document.getElementById('department')!, { target: { value: 'Administration' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('button', { name: 'Confirm and save' })
    fireEvent.change(document.getElementById('name_en')!, { target: { value: '' } })
    expect(screen.queryByRole('button', { name: 'Confirm and save' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.queryByRole('region', { name: 'Review changes before saving' })).not.toBeInTheDocument()
  })

  it('reviews status-shaped clearing of stale transfer details', async () => {
    render(<EmployeeForm mode="edit" initial={{ ...initial, transfer_site: 'Dubai' }} onSubmit={vi.fn()} />)
    fireEvent.change(document.getElementById('department')!, { target: { value: 'Administration' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    const review = await screen.findByRole('region', { name: 'Review changes before saving' })
    expect(within(review).getByRole('row', { name: /Dubai/ })).toHaveTextContent('Not set')
  })

  it('saves a valid new employee directly without an edit review', async () => {
    const onSubmit = vi.fn()
    render(<EmployeeForm mode="create" onSubmit={onSubmit} />)
    fireEvent.change(document.getElementById('id')!, { target: { value: 'G3190' } })
    fireEvent.change(document.getElementById('name_en')!, { target: { value: initial.name_en } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(screen.queryByRole('region', { name: 'Review changes before saving' })).not.toBeInTheDocument()
  })

  it('places a new employee in a unit, and never sends a place with an edit', async () => {
    const onSubmit = vi.fn()
    const { unmount } = render(<EmployeeForm mode="create" onSubmit={onSubmit} />)
    fireEvent.change(document.getElementById('id')!, { target: { value: 'T0012' } })
    fireEvent.change(document.getElementById('name_en')!, { target: { value: 'NOURA' } })
    fireEvent.change(document.getElementById('duty_post')!, { target: { value: 'Gate' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Enter the unit this post belongs to')).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.change(document.getElementById('duty_unit')!, { target: { value: ' العنصر النسائي ' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ duty_unit: 'العنصر النسائي', duty_post: 'Gate' })
    unmount()

    onSubmit.mockClear()
    render(<EmployeeForm mode="edit" initial={{ ...initial, duty_unit: 'السرية الأولى' }} onSubmit={onSubmit} />)
    fireEvent.change(document.getElementById('department')!, { target: { value: 'Administration' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(JSON.parse(JSON.stringify(onSubmit.mock.calls[0][0]))).not.toHaveProperty('duty_unit')
  })

  it('asks whom female staff work with, and only them', async () => {
    const onSubmit = vi.fn()
    const { unmount } = render(<EmployeeForm mode="create" onSubmit={onSubmit} />)
    fireEvent.change(document.getElementById('id')!, { target: { value: 'T0012' } })
    fireEvent.change(document.getElementById('name_en')!, { target: { value: 'NOURA' } })
    fireEvent.change(document.getElementById('duty_unit')!, { target: { value: 'female staff' } })
    await userEvent.click(screen.getByRole('combobox', { name: 'Works with' }))
    await userEvent.click(await screen.findByRole('option', { name: 'السرية الثالثة' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ works_with: 'السرية الثالثة' })

    // Another unit takes the choice away again.
    fireEvent.change(document.getElementById('duty_unit')!, { target: { value: 'السرية الأولى' } })
    expect(screen.queryByRole('combobox', { name: 'Works with' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1][0].works_with).toBeUndefined()
    unmount()

    onSubmit.mockClear()
    render(<EmployeeForm mode="edit" initial={{ ...initial, duty_unit: 'العنصر النسائي', works_with: null }} onSubmit={onSubmit} />)
    await userEvent.click(screen.getByRole('combobox', { name: 'Works with' }))
    await userEvent.click(await screen.findByRole('option', { name: 'السرية الأولى' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    const review = await screen.findByRole('region', { name: 'Review changes before saving' })
    expect(within(review).getByText('الدوام الرسمي')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ works_with: 'السرية الأولى' })
  })

  it('offers positions nobody holds yet and keeps their English name in step', () => {
    render(<EmployeeForm mode="create" onSubmit={vi.fn()} />)
    const arabic = document.getElementById('position_ar') as HTMLInputElement
    const english = document.getElementById('position') as HTMLInputElement
    expect([...arabic.list!.options].map((option) => option.value)).toContain('رئيس قسم النزيلات')
    fireEvent.change(arabic, { target: { value: 'رئيس قسم النزيلات' } })
    expect(english).toHaveValue('Head of the Female Inmates Section')
    fireEvent.change(arabic, { target: { value: 'مشر' } })
    expect(english).toHaveValue('')
    fireEvent.change(arabic, { target: { value: 'مشرف' } })
    expect(english).toHaveValue('Supervisor')
    fireEvent.change(english, { target: { value: 'Shift lead' } })
    fireEvent.change(arabic, { target: { value: 'حارس أمن' } })
    expect(english).toHaveValue('Shift lead')
  })

  it('keeps a saved English position until the Arabic one has a known English name', async () => {
    const onSubmit = vi.fn()
    render(
      <EmployeeForm mode="edit" initial={{ ...initial, position: 'Supervisor', position_ar: 'مشرف' }} onSubmit={onSubmit} />,
    )
    const arabic = document.getElementById('position_ar')!
    const english = document.getElementById('position')!
    fireEvent.change(arabic, { target: { value: '' } })
    expect(english).toHaveValue('Supervisor')
    fireEvent.change(arabic, { target: { value: 'حارس أمن' } })
    expect(english).toHaveValue('Security Guard')
    fireEvent.change(arabic, { target: { value: 'مشرف' } })
    fireEvent.change(arabic, { target: { value: 'مشرفة' } })
    expect(english).toHaveValue('Supervisor')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0][0]).toEqual({ position_ar: 'مشرفة' })
  })

  it('names who holds a refused number until another number is typed', async () => {
    const form = (holder: React.ComponentProps<typeof EmployeeForm>['numberHolder']) => (
      <MemoryRouter><EmployeeForm mode="create" onSubmit={vi.fn()} numberHolder={holder} /></MemoryRouter>
    )
    const { rerender } = render(form(null))
    const id = document.getElementById('id')!
    fireEvent.change(id, { target: { value: 'g5350' } })
    rerender(form({ number: 'G5350', id: 'G5350', name_en: 'Salem Ahmed', name_ar: null }))
    expect(screen.getByRole('alert')).toHaveTextContent('already registered to \u2068Salem Ahmed\u2069')
    expect(screen.getByRole('link', { name: 'Open existing record' })).toHaveAttribute('href', '/employees/G5350')
    await waitFor(() => expect(id).toHaveFocus())
    fireEvent.change(id, { target: { value: 'G5351' } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    fireEvent.change(id, { target: { value: 'G0100' } })
    rerender(form({ number: 'G0100', id: 'G0200', name_en: 'Salem Ahmed', name_ar: null }))
    expect(screen.getByRole('alert')).toHaveTextContent('whose number is now \u2068G0200\u2069')
  })
})

describe('EmployeeForm edit patches', () => {
  const withSeen = {
    ...initial,
    contact: '0501234567',
    updated_at: '2026-12-01T10:00:00',
  }

  it('submits only the changed contact with the mounted seen_at', async () => {
    const onSubmit = vi.fn()
    render(<EmployeeForm mode="edit" initial={withSeen} onSubmit={onSubmit} />)
    fireEvent.change(document.getElementById('contact')!, { target: { value: '0509999999' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0][0]).toEqual({
      contact: '0509999999',
      seen_at: '2026-12-01T10:00:00',
    })
  })

  it('sends an explicit clear as null', async () => {
    const onSubmit = vi.fn()
    render(<EmployeeForm mode="edit" initial={withSeen} onSubmit={onSubmit} />)
    fireEvent.change(document.getElementById('contact')!, { target: { value: '' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0][0]).toEqual({
      contact: null,
      seen_at: '2026-12-01T10:00:00',
    })
  })

  it('does not refresh seen_at from a background refetch of initial', async () => {
    const onSubmit = vi.fn()
    const { rerender } = render(
      <EmployeeForm mode="edit" initial={withSeen} onSubmit={onSubmit} />,
    )
    rerender(
      <EmployeeForm
        mode="edit"
        initial={{ ...withSeen, contact: '0507654321', updated_at: '2026-12-02T10:00:00' }}
        onSubmit={onSubmit}
      />,
    )
    fireEvent.change(document.getElementById('contact')!, { target: { value: '0509999999' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0][0]).toEqual({
      contact: '0509999999',
      seen_at: '2026-12-01T10:00:00',
    })
  })
})
