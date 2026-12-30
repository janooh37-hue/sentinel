/** A record keeps naming someone the lookup now refuses, in every form that opens one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  api, type InmateRegisterEntry, type ItemPermitRead, type VehicleFineRead, type VehicleMovementRead,
} from '@/lib/api'
import i18n from '@/lib/i18n'
import { EmployeeHeader } from '@/pages/application/EmployeeHeader'
import { EmployeePicker } from '@/pages/application/EmployeePicker'
import { CompletionForm } from '@/pages/application/statistics/CompletionForm'
import { ManualEntryForm } from '@/pages/application/statistics/ManualEntryForm'
import { ItemPermitFormDialog } from '@/pages/permits/ItemPermitFormDialog'
import { AccidentDialog } from '@/pages/vehicles/components/AccidentDialog'
import { FineDialog } from '@/pages/vehicles/components/FineDialog'

import { RecordEmployeesContext } from './recordEmployees'

const NAMED = { employee_id: 'G2', employee_name_en: 'Moved Person', employee_name_ar: null }
const entry = {
  id: 'm1', origin: 'manual', name: 'x', uid: '', wing: '', holding_no: '', nationality_label: '',
  reporter_id: 'G2', reporter_name: 'Moved Person', details_text: 'x', missing: [],
} as unknown as InmateRegisterEntry

function show(ui: React.JSX.Element): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
  return client
}

beforeEach(async () => {
  vi.restoreAllMocks()
  await i18n.changeLanguage('en')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
    JSON.stringify({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Not found' } }),
    { status: 404, headers: { 'Content-Type': 'application/json' } },
  ))
  vi.spyOn(api, 'getVehicle').mockResolvedValue({ id: 1, fines: [] } as never)
  vi.spyOn(api, 'listVehicles').mockResolvedValue([])
  vi.spyOn(api, 'listVehicleSites').mockResolvedValue([])
})

describe('someone the user may no longer choose', () => {
  it.each([
    ['item permit', <ItemPermitFormDialog open onOpenChange={vi.fn()} permit={{
      id: 1, recipient: 'x', zones: ['red'], site: 'x', items: [{ name: 'x', quantity: 1 }],
      ...NAMED, employee_name: 'Moved Person',
    } as unknown as ItemPermitRead} />],
    ['fine', <FineDialog open onOpenChange={vi.fn()} vehicle={{ id: 1, plate_code: '1', plate_number: '1' }} fine={{
      id: 1, vehicle_id: 1, date: '2026-11-10', time: null, amount_fils: 100, payment_status: 'unpaid', ...NAMED,
    } as unknown as VehicleFineRead} />],
    ['accident on a trip', <AccidentDialog open onOpenChange={vi.fn()} sourceMovement={{
      id: 1, vehicle_id: 1, vehicle_plate_label: '1', checked_out_at: '2026-11-10T08:00:00Z',
      returned_at: '2026-11-10T09:00:00Z', checkout_odometer_km: 1, ...NAMED,
    } as unknown as VehicleMovementRead} />],
    ['inmate register row', <ManualEntryForm entry={entry} year={2026} month={11} isWriting={false} onCreate={vi.fn()} onUpdate={vi.fn()} />],
    ['inmate report', <CompletionForm sourceEntry={entry} reportEntries={[]} isWriting={false} onComplete={vi.fn()} />],
  ])('is named on their %s', async (_record, form) => {
    const client = show(form)
    await waitFor(() => expect(client.getQueryCache().getAll().some(
      ({ queryKey, state }) => queryKey.at(-1) === 'G2' && state.status === 'error',
    )).toBe(true))
    // A dialog may open on the picker, which then shows its search box.
    await userEvent.keyboard('{Escape}')
    expect(screen.getByDisplayValue('Moved Person — G2')).toBeInTheDocument()
  })

  it('is named on the employee strip of a returned form, and nobody else is', async () => {
    show(
      <RecordEmployeesContext.Provider value={[{ id: 'G2', name_en: 'Moved Person' }]}>
        <EmployeeHeader selectedId="G2" onSelect={vi.fn()} />
        <EmployeePicker selectedId="G3" onSelect={vi.fn()} />
      </RecordEmployeesContext.Provider>,
    )
    expect(await screen.findByDisplayValue(/^G3 — Couldn't load/)).toBeInTheDocument()
    expect(screen.getByText('Moved Person')).toBeVisible()
  })
})
