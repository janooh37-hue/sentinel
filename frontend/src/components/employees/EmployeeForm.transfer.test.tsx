import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { EmployeeRead } from '@/lib/api'
import { EmployeeForm } from './EmployeeForm'

const BASE = { id: 'G3190', name_en: 'ABDULLA ALABRI', status: 'Active' } as Partial<EmployeeRead>

async function chooseStatus(label: string) {
  await userEvent.click(screen.getByRole('combobox', { name: /^Status/ }))
  await userEvent.click(await screen.findByRole('option', { name: label }))
}

function setDate(id: string, value: string) {
  const el = document.getElementById(id) as HTMLInputElement
  // userEvent.type is unreliable for date inputs in jsdom; fire a change directly.
  return userEvent.clear(el).then(() => userEvent.type(el, value))
}

describe('EmployeeForm transfer fields', () => {
  it('shows site + return date only for Transferred and blocks submit without a site', async () => {
    const onSubmit = vi.fn()
    render(<EmployeeForm mode="edit" initial={BASE} onSubmit={onSubmit} />)
    expect(document.getElementById('transfer_site')).toBeNull()
    expect(document.getElementById('transfer_return_date')).toBeNull()

    await chooseStatus('Transferred')
    expect(document.getElementById('transfer_site')).not.toBeNull()
    expect(document.getElementById('transfer_return_date')).not.toBeNull()
    expect(screen.getByText(/Destination site/)).toHaveTextContent('*')

    await setDate('end_date', '2026-08-15')
    await userEvent.click(screen.getByRole('button', { name: /save/i }))
    expect(
      await screen.findByText('Destination site is required for a transfer'),
    ).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('rejects a return date that is not after the effective date', async () => {
    const onSubmit = vi.fn()
    render(<EmployeeForm mode="edit" initial={BASE} onSubmit={onSubmit} />)
    await chooseStatus('Transferred')
    await setDate('end_date', '2026-08-15')
    await userEvent.type(document.getElementById('transfer_site') as HTMLElement, 'Dubai')
    await setDate('transfer_return_date', '2026-08-15')
    await userEvent.click(screen.getByRole('button', { name: /save/i }))
    expect(
      await screen.findByText('Expected return date must be after the effective date'),
    ).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('submits transfer_site and transfer_return_date for Transferred', async () => {
    const onSubmit = vi.fn()
    render(<EmployeeForm mode="edit" initial={BASE} onSubmit={onSubmit} />)
    await chooseStatus('Transferred')
    await setDate('end_date', '2026-08-15')
    await userEvent.type(document.getElementById('transfer_site') as HTMLElement, 'Dubai')
    await setDate('transfer_return_date', '2026-11-15')
    await userEvent.click(screen.getByRole('button', { name: /save/i }))
    expect(onSubmit).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const payload = onSubmit.mock.calls[0][0]
    expect(payload).toMatchObject({
      status: 'Transferred',
      end_date: '2026-08-15',
      transfer_site: 'Dubai',
      transfer_return_date: '2026-11-15',
      effective_date: null,
    })
  })

  it('switches Active to Loaned without transfer fields or a required end/return date', async () => {
    const onSubmit = vi.fn()
    render(<EmployeeForm mode="edit" initial={BASE} onSubmit={onSubmit} />)
    await chooseStatus('Loaned')
    expect(document.getElementById('transfer_site')).toBeNull()
    expect(document.getElementById('transfer_return_date')).toBeNull()
    expect(document.getElementById('effective_date')).toBeNull()
    expect(document.querySelector('label[for="end_date"]')).not.toHaveTextContent('*')
    await userEvent.click(screen.getByRole('button', { name: /save/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      status: 'Loaned',
      end_date: null,
      transfer_site: null,
      transfer_return_date: null,
      effective_date: null,
    })
  })

  it('omits transfer fields and effective_date for a non-Transferred status', async () => {
    const onSubmit = vi.fn()
    render(
      <EmployeeForm
        mode="edit"
        initial={{ ...BASE, transfer_site: 'Stale', transfer_return_date: '2026-11-15' }}
        onSubmit={onSubmit}
      />,
    )
    await userEvent.type(document.getElementById('name_en') as HTMLElement, ' UPDATED')
    await userEvent.click(screen.getByRole('button', { name: /save/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const payload = onSubmit.mock.calls[0][0]
    expect(payload).not.toHaveProperty('transfer_site')
    expect(payload).not.toHaveProperty('transfer_return_date')
    expect(payload).not.toHaveProperty('effective_date')
  })

  it.each(['Active', 'Loaned'] as const)('includes effective_date when reactivating Transferred to %s', async (status) => {
    const onSubmit = vi.fn()
    render(
      <EmployeeForm
        mode="edit"
        initial={{
          ...BASE,
          status: 'Transferred',
          end_date: '2026-08-15',
          transfer_site: 'Dubai',
        }}
        onSubmit={onSubmit}
      />,
    )
    await chooseStatus(status)
    expect(document.getElementById('effective_date')).not.toBeNull()
    await setDate('effective_date', '2026-09-01')
    await userEvent.click(screen.getByRole('button', { name: /save/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const payload = onSubmit.mock.calls[0][0]
    expect(payload.status).toBe(status)
    expect(payload.effective_date).toBe('2026-09-01')
    expect(payload.transfer_site).toBeNull()
  })

  it.each(['Active', 'Loaned'] as const)('leaves a pending transfer\'s site and return date alone on a name-only %s save', async (status) => {
    // Regression: a still-working employee with pending_status=Transferred must
    // not be sent null transfer fields, or the flip lands a site-less transfer.
    const onSubmit = vi.fn()
    render(
      <EmployeeForm
        mode="edit"
        initial={{
          ...BASE,
          status,
          end_date: '2099-08-15',
          pending_status: 'Transferred',
          transfer_site: 'Abu Dhabi',
          transfer_return_date: '2099-11-15',
        }}
        onSubmit={onSubmit}
      />,
    )
    await userEvent.type(document.getElementById('name_en') as HTMLElement, ' UPDATED')
    await userEvent.click(screen.getByRole('button', { name: /save/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const payload = onSubmit.mock.calls[0][0]
    expect(payload).not.toHaveProperty('status')
    expect(payload).not.toHaveProperty('transfer_site')
    expect(payload).not.toHaveProperty('transfer_return_date')
    expect(payload).not.toHaveProperty('effective_date')
  })
})

describe('EmployeeForm status patch coupling', () => {
  it('submits the coupled status/departure fields with seen_at', async () => {
    const onSubmit = vi.fn()
    render(
      <EmployeeForm
        mode="edit"
        initial={{ ...BASE, updated_at: '2026-12-01T10:00:00' }}
        onSubmit={onSubmit}
      />,
    )
    await chooseStatus('Resigned')
    await setDate('end_date', '2099-08-15')
    await userEvent.click(screen.getByRole('button', { name: /save/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0][0]).toEqual({
      status: 'Resigned',
      end_date: '2099-08-15',
      transfer_site: null,
      transfer_return_date: null,
      effective_date: null,
      seen_at: '2026-12-01T10:00:00',
    })
  })
})
