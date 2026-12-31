/**
 * ProfileTab section cards tests — Task 9 redesign + inline gap editor.
 *
 * Covers:
 *  - duty unit/post rows render with new field keys
 *  - Transfer button renders for editors
 *  - nationality row shows notSetF + addNow button when missing
 *  - nationality row shows value when not missing
 *  - section pill shows sectionMissing / sectionComplete
 *  - near-expiry chip when uae_id_expiry within 90 days / absent when far
 *  - addNow opens a type-aware inline editor in the row (text vs date input)
 *  - saving the inline editor PATCHes the single field
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { vi, test, expect, beforeEach } from 'vitest'

const updateEmployee = vi.fn().mockResolvedValue({})
const uploadVaultFile = vi.fn().mockResolvedValue({ filename: 'Certificate.pdf' })
const hasCapability = vi.fn<(cap: string) => boolean>()

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, isError: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: (opts: {
    mutationFn: () => Promise<unknown>
    onSuccess?: () => void
    onError?: (e: unknown) => void
  }) => ({
    isPending: false,
    mutate: () => {
      opts
        .mutationFn()
        .then(() => opts.onSuccess?.())
        .catch((e: unknown) => opts.onError?.(e))
    },
  }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, options?: { count?: number }) =>
      k === 'employees.lookup.daysLeft' && options?.count !== undefined
        ? `${k}:${options.count}`
        : k,
    i18n: { language: 'en' },
  }),
}))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/api', () => ({
  api: {
    updateEmployee: (...args: unknown[]) => updateEmployee(...args),
    uploadVaultFile: (...args: unknown[]) => uploadVaultFile(...args),
    getVault: vi.fn(),
  },
  apiErrorMessage: (e: unknown) => String(e),
}))
vi.mock('@/lib/authContext', async (original) => ({
  ...(await original<object>()),
  useAuth: () => ({ user: { id: 7 } }),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: hasCapability }),
}))
vi.mock('@/components/employees/SignaturePad', () => ({ SignaturePad: () => null }))
// ProfileTab imports './PassportField' — mock the same specifier (test lives in the same dir).
vi.mock('./PassportField', () => ({ PassportField: () => null }))
vi.mock('@/components/employees/IdentityDocCard', () => ({ IdentityDocCard: () => null }))
vi.mock('../TransferEmployeeDialog', () => ({ TransferEmployeeDialog: () => null }))

import { ProfileTab } from './ProfileTab'
import type { EmployeeRead } from '@/lib/api'

beforeEach(() => {
  updateEmployee.mockClear()
  hasCapability.mockReturnValue(true)
})

const baseEmployee = {
  id: 'G100',
  name_en: 'John',
  name_ar: 'جون',
  status: 'Active',
  nationality: 'Emirati',
  dob: '1990-01-15',
  contact: '0501234567',
  msg_language: 'en',
  position: 'Guard',
  department: 'Operations',
  duty_unit: 'Unit 1',
  duty_post: 'Post A',
  doj: '2020-01-01',
  doj_company: '2018-01-01',
  uae_id_no: '784-1990-1234567-1',
  uae_id_expiry: null,
  passport_no: 'A1234567',
  passport_expiry: null,
  iban: null,
} as unknown as EmployeeRead

test('vault managers can file a batch from the profile with prefilled names without edit or document generation', async () => {
  hasCapability.mockImplementation((cap) => cap === 'employees.vault.manage' || cap === 'employees.view')
  render(<ProfileTab employee={baseEmployee} missing={[]} />)
  expect(screen.getByText('employee.docs.upload.destinationNote')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'employee.docs.upload.button' }))
  expect(await screen.findByRole('dialog')).toHaveTextContent('G100')
  const first = new File(['pdf'], 'Certificate.pdf', { type: 'application/pdf' })
  const second = new File(['pdf'], 'شهادة تدريب.pdf', { type: 'application/pdf' })
  fireEvent.change(screen.getByLabelText('employee.docs.upload.choose'), { target: { files: [first, second] } })
  expect(screen.getByDisplayValue('Certificate')).toBeInTheDocument()
  expect(screen.getByDisplayValue('شهادة تدريب')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'employee.docs.upload.submit' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(uploadVaultFile.mock.calls).toEqual([
    ['G100', 'profile_pdfs', first, first.name],
    ['G100', 'profile_pdfs', second, second.name],
  ])
})

test('editing a profile does not grant PDF filing', () => {
  hasCapability.mockImplementation((cap) => cap !== 'employees.vault.manage')
  render(<ProfileTab employee={baseEmployee} missing={[]} />)
  expect(screen.queryByRole('button', { name: 'employee.docs.upload.button' })).not.toBeInTheDocument()
  expect(screen.queryByText('employee.docs.upload.profileTitle')).not.toBeInTheDocument()
})

test('renders duty unit and post values', () => {
  const employee = {
    id: 'G100',
    name_en: 'John',
    status: 'Active',
    duty_unit: 'السرية الأولى',
    duty_post: 'البوابة الرئيسية',
  } as unknown as EmployeeRead
  render(<ProfileTab employee={employee} missing={[]} />)
  expect(screen.getByText('dutyLocations.cover.homeUnit')).toBeInTheDocument()
  expect(screen.getByText('السرية الأولى')).toBeInTheDocument()
  expect(screen.getByText('dutyLocations.cover.homePost')).toBeInTheDocument()
  expect(screen.getByText('البوابة الرئيسية')).toBeInTheDocument()
})

test('shows Transfer button for editors', () => {
  const employee = { id: 'G100', name_en: 'John', status: 'Active' } as unknown as EmployeeRead
  render(<ProfileTab employee={employee} missing={[]} />)
  expect(screen.getByText('employee.profile.transfer')).toBeInTheDocument()
})

test('hides Transfer when duty transfer is denied but employee editing is allowed', () => {
  hasCapability.mockImplementation((cap) => cap !== 'documents.duty_transfer')
  render(<ProfileTab employee={baseEmployee} missing={[]} />)
  expect(screen.queryByText('employee.profile.transfer')).not.toBeInTheDocument()
})

test('nationality row shows notSetF text and add button when nationality is missing', () => {
  render(<ProfileTab employee={baseEmployee} missing={['nationality']} />)
  expect(screen.getByText('employee.gaps.notSetF')).toBeInTheDocument()
  expect(screen.getByText('employee.gaps.addNow')).toBeInTheDocument()
})

test('nationality row shows value when not in missing list', () => {
  render(<ProfileTab employee={baseEmployee} missing={[]} />)
  expect(screen.getByText('Emirati')).toBeInTheDocument()
  expect(screen.queryByText('employee.gaps.notSetF')).not.toBeInTheDocument()
})

test('section pill shows sectionMissing when fields are missing', () => {
  render(<ProfileTab employee={baseEmployee} missing={['nationality']} />)
  expect(screen.getAllByText('employee.gaps.sectionMissing').length).toBeGreaterThan(0)
})

test('section pill shows sectionComplete for all sections when no fields are missing', () => {
  render(<ProfileTab employee={baseEmployee} missing={[]} />)
  expect(screen.queryByText('employee.gaps.sectionMissing')).not.toBeInTheDocument()
  expect(screen.getAllByText('employee.gaps.sectionComplete').length).toBe(4)
})

test('near-expiry chip renders when uae_id_expiry is within 90 days', () => {
  const near = new Date()
  near.setDate(near.getDate() + 60)
  const expiry = near.toISOString().split('T')[0]
  const employee = { ...baseEmployee, uae_id_expiry: expiry } as unknown as EmployeeRead
  render(<ProfileTab employee={employee} missing={[]} />)
  expect(screen.getByText(/employees\.lookup\.daysLeft/)).toBeInTheDocument()
})

test('near-expiry chip is absent when uae_id_expiry is far away', () => {
  const far = new Date()
  far.setFullYear(far.getFullYear() + 2)
  const expiry = far.toISOString().split('T')[0]
  const employee = { ...baseEmployee, uae_id_expiry: expiry } as unknown as EmployeeRead
  render(<ProfileTab employee={employee} missing={[]} />)
  expect(screen.queryByText(/employees\.lookup\.daysLeft/)).not.toBeInTheDocument()
})

test('near-expiry count uses calendar days at each boundary', () => {
  // Mid-afternoon clock: a part-day offset must not shift the calendar-day count.
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date(2026, 5, 15, 15, 0, 0))
    const cases: Array<[string, string | null]> = [
      ['2026-06-14', null], // expired yesterday
      ['2026-06-15', 'employees.lookup.daysLeft:0'], // expires today
      ['2026-06-16', 'employees.lookup.daysLeft:1'], // expires tomorrow
      ['2026-06-29', 'employees.lookup.daysLeft:14'], // 14 calendar days ahead
      ['2026-09-13', 'employees.lookup.daysLeft:90'], // inclusive upper threshold
      ['2026-09-14', null], // beyond 90 days
    ]
    for (const [expiry, expected] of cases) {
      const employee = { ...baseEmployee, uae_id_expiry: expiry } as unknown as EmployeeRead
      const { unmount } = render(<ProfileTab employee={employee} missing={[]} />)
      if (expected === null) {
        expect(screen.queryByText(/employees\.lookup\.daysLeft/)).not.toBeInTheDocument()
      } else {
        expect(screen.getByText(expected)).toBeInTheDocument()
      }
      unmount()
    }
  } finally {
    vi.useRealTimers()
  }
})

test('addNow opens an inline text editor and saving PATCHes the single field', async () => {
  render(<ProfileTab employee={baseEmployee} missing={['nationality']} />)
  fireEvent.click(screen.getByText('employee.gaps.addNow'))
  const input = screen.getByLabelText('employee.field.nationality')
  expect(input).toHaveAttribute('type', 'text')
  fireEvent.change(input, { target: { value: 'Mauritanian' } })
  fireEvent.click(screen.getByText('common.save'))
  await waitFor(() =>
    expect(updateEmployee).toHaveBeenCalledWith('G100', { nationality: 'Mauritanian' }),
  )
})

test('date fields get a date input in the inline editor', () => {
  render(<ProfileTab employee={{ ...baseEmployee, dob: null } as unknown as EmployeeRead} missing={['dob']} />)
  fireEvent.click(screen.getByText('employee.gaps.addNow'))
  expect(screen.getByLabelText('employee.field.dob')).toHaveAttribute('type', 'date')
})

test('cancel closes the inline editor without saving', () => {
  render(<ProfileTab employee={baseEmployee} missing={['nationality']} />)
  fireEvent.click(screen.getByText('employee.gaps.addNow'))
  fireEvent.click(screen.getByText('common.cancel'))
  expect(screen.queryByLabelText('employee.field.nationality')).not.toBeInTheDocument()
  expect(updateEmployee).not.toHaveBeenCalled()
})

test('requestedFixField opens the editor for that field and reports handled', () => {
  const onFixHandled = vi.fn()
  render(
    <ProfileTab
      employee={baseEmployee}
      missing={['nationality']}
      requestedFixField="nationality"
      onFixHandled={onFixHandled}
    />,
  )
  expect(screen.getByLabelText('employee.field.nationality')).toBeInTheDocument()
  expect(onFixHandled).toHaveBeenCalled()
})
