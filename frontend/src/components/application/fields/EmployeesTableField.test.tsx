/**
 * EmployeesTableField — release-list picker tests.
 *
 * Drives the shared EmployeePicker combobox: focus opens the list (lookupEmployees),
 * clicking a row resolves the employee (getEmployeeLookup) and appends a table row.
 * Mocks `@/lib/api`; i18n comes from the global test/setup.ts.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useForm, FormProvider } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import i18n from 'i18next'

import { buildZodSchema } from '@/lib/applicationFormSchema'
import type { TemplateField } from '../types'

const mobileViewport = { value: false }
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => mobileViewport.value }))

vi.mock('@/lib/api', () => ({
  api: {
    lookupEmployees: vi.fn(),
    getEmployeeLookup: vi.fn(),
  },
  ApiError: class ApiError extends Error {
    code?: string
  },
}))

import { EmployeesTableField } from './EmployeesTableField'
import { api } from '@/lib/api'

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
}

type Columns = { key: string; label_en: string; label_ar: string }[]

const PASSPORT_COLUMNS: Columns = [
  { key: 'nationality', label_en: 'Nationality', label_ar: 'الجنسية' },
  { key: 'passport_no', label_en: 'Passport No', label_ar: 'رقم جواز السفر' },
]

const onItems = vi.fn()

function Host({
  columns = PASSPORT_COLUMNS,
  initialRows = [],
}: {
  columns?: Columns
  initialRows?: Record<string, string>[]
}) {
  const rosterField: TemplateField = {
    id: 'items',
    type: 'employees_table',
    label_en: 'Employees',
    label_ar: 'الموظفون',
    required: true,
    columns,
  }
  const methods = useForm({
    defaultValues: { items: initialRows },
    resolver: zodResolver(buildZodSchema([rosterField], i18n.t)),
  })
  return (
    <QueryClientProvider client={makeClient()}>
      <FormProvider {...methods}>
        <form onSubmit={methods.handleSubmit((v) => onItems(v.items))}>
          <EmployeesTableField
            name="items"
            label_en="Employees"
            label_ar="الموظفون"
            required
            columns={columns}
          />
          <button type="submit">submit</button>
        </form>
      </FormProvider>
    </QueryClientProvider>
  )
}

const EMP = {
  id: 'G1234',
  name_en: 'Ali Hassan',
  name_ar: 'علي حسن',
  nationality: 'Egyptian',
  passport_no: 'A1112223',
  position: 'Security Guard',
  position_ar: 'حارس أمن',
  uae_id_no: '784-1990-1234567-1',
  uae_id_expiry: '2028-03-14',
  department: 'Ops',
}

async function pickFirstEmployee() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('combobox'))
  await user.click(await screen.findByRole('option'))
}

beforeEach(() => {
  vi.clearAllMocks()
  mobileViewport.value = false
  vi.mocked(api.lookupEmployees).mockResolvedValue({ items: [EMP] } as never)
  vi.mocked(api.getEmployeeLookup).mockResolvedValue(EMP as never)
})

describe('EmployeesTableField', () => {
  it('appends a row filled from the picked employee (Arabic name)', async () => {
    render(<Host />)
    await pickFirstEmployee()
    await waitFor(() => expect(screen.getByText('G1234')).toBeInTheDocument())
    expect(screen.getByText('علي حسن')).toBeInTheDocument()
    expect(screen.getByDisplayValue('A1112223')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Egyptian')).toBeInTheDocument()
    expect(api.getEmployeeLookup).toHaveBeenCalledWith('G1234')
  })

  it('rejects a duplicate employee (no second row)', async () => {
    render(<Host />)
    await pickFirstEmployee()
    await screen.findByText('G1234')
    await pickFirstEmployee()
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getAllByText('G1234')).toHaveLength(1)
    expect(api.getEmployeeLookup).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('adds, edits and submits a roster past 15 rows (mobile=%s)', async (mobile) => {
    mobileViewport.value = mobile
    const existingRows = Array.from({ length: 15 }, (_, i) => ({
      employee_id: `G${2000 + i}`,
      name: `موظف ${i + 1}`,
      nationality: 'Egyptian',
      passport_no: `P${2000 + i}`,
    }))
    render(<Host initialRows={existingRows} />)

    await pickFirstEmployee()
    fireEvent.change(await screen.findByRole('textbox', { name: 'Passport No · G1234' }), {
      target: { value: 'P9999' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    await waitFor(() =>
      expect(onItems).toHaveBeenCalledWith([
        ...existingRows,
        { employee_id: 'G1234', name: 'علي حسن', nationality: 'Egyptian', passport_no: 'P9999' },
      ]),
    )
  })

  it('still requires at least one employee', async () => {
    render(<Host />)
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(onItems).not.toHaveBeenCalled()
  })

  it('prefills the UAE ID columns, with the expiry in the paper date format', async () => {
    render(
      <Host
        columns={[
          { key: 'nationality', label_en: 'Nationality', label_ar: 'الجنسية' },
          { key: 'uae_id_no', label_en: 'Emirates ID No', label_ar: 'رقم الهوية' },
          { key: 'uae_id_expiry', label_en: 'ID Expiry', label_ar: 'تاريخ انتهاء الهوية' },
        ]}
      />,
    )
    await pickFirstEmployee()
    await waitFor(() => expect(screen.getByText('G1234')).toBeInTheDocument())
    expect(screen.getByRole('columnheader', { name: 'Emirates ID No' })).toBeInTheDocument()
    expect(screen.queryByDisplayValue('A1112223')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    await waitFor(() =>
      expect(onItems).toHaveBeenCalledWith([
        {
          employee_id: 'G1234',
          name: 'علي حسن',
          nationality: 'Egyptian',
          uae_id_no: '784-1990-1234567-1',
          uae_id_expiry: '14/03/2028',
        },
      ]),
    )
  })

  it('prefills the Work ID job title in Arabic', async () => {
    render(
      <Host
        columns={[{ key: 'position', label_en: 'Job Title', label_ar: 'المسمى الوظيفي' }]}
      />,
    )
    await pickFirstEmployee()
    await waitFor(() => expect(screen.getByDisplayValue('حارس أمن')).toBeInTheDocument())
  })

  it('renders stacked mobile row cards below md and submits the same payload', async () => {
    mobileViewport.value = true
    render(<Host />)
    await pickFirstEmployee()
    await waitFor(() => expect(screen.getByText('G1234')).toBeInTheDocument())
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    expect(screen.getByText('علي حسن')).toBeInTheDocument()
    expect(screen.getByDisplayValue('A1112223')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    await waitFor(() =>
      expect(onItems).toHaveBeenCalledWith([
        {
          employee_id: 'G1234',
          name: 'علي حسن',
          nationality: 'Egyptian',
          passport_no: 'A1112223',
        },
      ]),
    )
  })
})
