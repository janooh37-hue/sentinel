/**
 * EmployeeIdCard — the time-sheet action on the employee record.
 *
 * The card is the record's ONLY action surface: `EmployeeDetailPage` has no
 * `isMobile`, no `DropdownMenu` and no `md:hidden` / `hidden md:` pair anywhere
 * in the file — it hands three callbacks to this one child, and the card's
 * action row is a single responsive flex row inside a sidebar that stacks below
 * `md` (`EmployeeDetailPage.tsx:245-248`). So one button covers both viewports
 * and there is no second surface to keep in step.
 *
 * Wrapper: `QueryClientProvider` (the card owns `useEmployeePhoto`'s mutations)
 * plus a mocked `useCapabilities`, which is the repo's way of flipping one
 * capability per test — `components/perms/CapabilityGate.test.tsx:69-73`. The
 * real i18n is deliberately left in place (`src/test/setup.ts` initialises `en`
 * synchronously): every label under test is INTERPOLATED, so a `t: (k) => k`
 * stub would assert the key back to itself and prove nothing about the month.
 *
 * `Date` alone is faked (`toFake: ['Date']`), not the timer queue: the month a
 * record offers is derived from today, and leaving `setTimeout` real keeps
 * React's and react-query's scheduling untouched.
 */
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const caps = vi.hoisted(() => new Set<string>())

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: caps,
    isLoading: false,
    has: (cap: string) => caps.has(cap),
  }),
}))

import type { EmployeeRead } from '@/lib/api'
import { EmployeeIdCard } from './EmployeeIdCard'

const EMPLOYEE = {
  id: 'G7141',
  name_en: 'Rasel Miah',
  name_ar: 'راسل ميه',
  status: 'Active',
  pending_status: null,
  end_date: null,
  has_photo: false,
  department: 'Security',
  duty_unit: 'JD 908',
  position: 'Security Guard',
} as unknown as EmployeeRead

function wrap(employee: EmployeeRead, onTimesheet = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <EmployeeIdCard
        employee={employee}
        onEdit={vi.fn()}
        onAddLeave={vi.fn()}
        onGenerate={vi.fn()}
        onTimesheet={onTimesheet}
      />
    </QueryClientProvider>,
  )
  return onTimesheet
}

beforeEach(() => {
  caps.clear()
  // 21 Aug 2026, local — so the month that just ended is July 2026.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 7, 21))
})
afterEach(() => vi.useRealTimers())

describe('EmployeeIdCard — the time-sheet action', () => {
  it('offers the month that just ended for an employee who is still on the roster', () => {
    caps.add('timesheet.view')
    const onTimesheet = wrap(EMPLOYEE)

    // The workbooks are produced after a month closes, not during it — the
    // same rule the time-sheet page opens on.
    const button = screen.getByRole('button', { name: 'Time sheet · July' })
    fireEvent.click(button)
    expect(onTimesheet).toHaveBeenCalledTimes(1)
    expect(onTimesheet).toHaveBeenCalledWith({ year: 2026, month: 7, months: 1 })
  })

  it('asks for the departure month and the one before it once a record has an end date', () => {
    caps.add('timesheet.view')
    const onTimesheet = wrap({ ...EMPLOYEE, end_date: '2026-03-31' } as EmployeeRead)

    const button = screen.getByRole('button', { name: 'Time sheet · 2 months' })
    // ONE workbook, two sheets, earlier first, named for the later month — so
    // the button states the span rather than claiming two files.
    expect(button).toHaveAttribute(
      'title',
      expect.stringContaining('February and March 2026'),
    )
    // Visible, not hover-only: a `title` is a description no keyboard or touch
    // operator ever reads.
    expect(screen.getByText('Both months: February and March 2026.')).toBeInTheDocument()
    fireEvent.click(button)
    // The month of departure. The server adds the month before it.
    expect(onTimesheet).toHaveBeenCalledWith({ year: 2026, month: 3, months: 2 })
  })

  it('names December of the previous year for a January departure', () => {
    // The trap: `new Date('2026-01-15')` is UTC midnight, so `getMonth()` west
    // of Greenwich reads December and the record would fetch the wrong month.
    caps.add('timesheet.view')
    const onTimesheet = wrap({ ...EMPLOYEE, end_date: '2026-01-15' } as EmployeeRead)

    const button = screen.getByRole('button', { name: 'Time sheet · 2 months' })
    expect(button).toHaveAttribute(
      'title',
      expect.stringContaining('December 2025 and January 2026'),
    )
    fireEvent.click(button)
    expect(onTimesheet).toHaveBeenCalledWith({ year: 2026, month: 1, months: 2 })
  })

  it('offers the ordinary single month for a departure that has not happened yet', () => {
    // A resignation dated ahead keeps `status` Active and parks the target in
    // `pending_status`; the row is still live. Nothing downstream would refuse
    // the two-month export — a live row is seeded `P` on every day, and the
    // span renderer only 404s when the employee is on neither month — so the
    // operator would be handed a workbook asserting a manned post on days that
    // have not happened, AND would lose the last-completed-month export for
    // this employee until the nightly flip.
    caps.add('timesheet.view')
    const onTimesheet = wrap({
      ...EMPLOYEE,
      status: 'Active',
      pending_status: 'Resigned',
      end_date: '2026-09-30',
    } as EmployeeRead)

    fireEvent.click(screen.getByRole('button', { name: 'Time sheet · July' }))
    expect(onTimesheet).toHaveBeenCalledWith({ year: 2026, month: 7, months: 1 })
    expect(screen.queryByText(/Both months/)).not.toBeInTheDocument()
  })

  it('still takes two months for a departure in the month that just ended', () => {
    // The boundary itself: August has not ended, July has. A departure dated
    // inside the last completed month is the handover.
    caps.add('timesheet.view')
    const onTimesheet = wrap({ ...EMPLOYEE, end_date: '2026-07-31' } as EmployeeRead)

    fireEvent.click(screen.getByRole('button', { name: 'Time sheet · 2 months' }))
    expect(onTimesheet).toHaveBeenCalledWith({ year: 2026, month: 7, months: 2 })
  })

  it('treats an unparseable end date as no departure at all', () => {
    caps.add('timesheet.view')
    const onTimesheet = wrap({ ...EMPLOYEE, end_date: 'not-a-date' } as EmployeeRead)

    fireEvent.click(screen.getByRole('button', { name: 'Time sheet · July' }))
    expect(onTimesheet).toHaveBeenCalledWith({ year: 2026, month: 7, months: 1 })
  })

  it('withholds the action from an operator who cannot see the time sheet', () => {
    caps.add('employees.edit')
    wrap(EMPLOYEE)

    expect(screen.queryByRole('button', { name: /Time sheet/ })).not.toBeInTheDocument()
    // The rest of the card is untouched.
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
  })

  it('offers it to an operator who may read the sheet but not edit the record', () => {
    // Amendment A3: `timesheet.view` is the operator capability and the
    // per-employee export freezes nothing, so this is exactly the case that
    // must work.
    caps.add('timesheet.view')
    wrap(EMPLOYEE)

    expect(screen.getByRole('button', { name: 'Time sheet · July' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
  })
})

describe('EmployeeIdCard — status pill dates', () => {
  it('offers a correction-only entry without profile-edit permission', () => {
    caps.add('employees.change_id')
    wrap(EMPLOYEE)
    expect(screen.getByRole('button', { name: 'Correct employee number' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /photo/i })).not.toBeInTheDocument()
  })

  it('shows the departure date on a resigned employee', () => {
    wrap({ ...EMPLOYEE, status: 'Resigned', end_date: '2026-08-15' } as EmployeeRead)
    expect(screen.getByText(/Resigned · .*15\/08\/2026/)).toBeInTheDocument()
  })

  it('shows site, date and expected return on a transferred employee', () => {
    wrap({
      ...EMPLOYEE,
      status: 'Transferred',
      end_date: '2026-08-15',
      transfer_site: 'Port A',
      transfer_return_date: '2026-11-15',
    } as EmployeeRead)
    expect(
      screen.getByText(/Transferred · .*Port A.* · .*15\/08\/2026.* → .*15\/11\/2026/),
    ).toBeInTheDocument()
  })
})

/**
 * The enlarged photo. Hover (a mouse pointer) or keyboard focus shows the
 * peek, a non-modal enlargement marked `data-photo-peek`; a click or tap opens
 * the full view as a dialog named after the employee. The peek's open delay
 * (hover intent) runs on real timers, so the open assertions wait for it.
 */
describe('EmployeeIdCard — photo preview', () => {
  const WITH_PHOTO = { ...EMPLOYEE, has_photo: true, photo_version: 'v7' } as EmployeeRead
  const PHOTO_SRC = '/api/v1/employees/G7141/photo?v=v7'
  const peek = (): HTMLElement | null => document.querySelector('[data-photo-peek]')
  const viewButton = (): HTMLElement => screen.getByRole('button', { name: 'View photo of Rasel Miah' })

  it('enlarges the photo while a mouse hovers it, and shrinks it when the mouse leaves', async () => {
    wrap(WITH_PHOTO)
    fireEvent.pointerEnter(viewButton(), { pointerType: 'mouse' })
    await waitFor(() => expect(peek()).not.toBeNull())
    expect(peek()!.querySelector('img')).toHaveAttribute('src', PHOTO_SRC)

    fireEvent.pointerLeave(viewButton(), { pointerType: 'mouse' })
    await waitFor(() => expect(peek()).toBeNull())
  })

  it('shows the same enlargement on keyboard focus, and Escape closes it', async () => {
    wrap(WITH_PHOTO)
    act(() => viewButton().focus())
    await waitFor(() => expect(peek()).not.toBeNull())

    fireEvent.keyDown(viewButton(), { key: 'Escape' })
    await waitFor(() => expect(peek()).toBeNull())
    expect(viewButton()).toHaveFocus()
  })

  it('opens the full view on a click, and its close control dismisses it', async () => {
    wrap(WITH_PHOTO)
    fireEvent.click(viewButton())
    const dialog = await screen.findByRole('dialog', { name: 'Rasel Miah' })
    expect(dialog.querySelector('img')).toHaveAttribute('src', PHOTO_SRC)

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('refits the full view when the viewport narrows while it is open', async () => {
    const initialWidth = window.innerWidth
    try {
      Object.defineProperty(window, 'innerWidth', { value: 844 })
      wrap(WITH_PHOTO)
      const tilePhoto = viewButton().querySelector('img')!
      Object.defineProperties(tilePhoto, {
        naturalWidth: { value: 1200 },
        naturalHeight: { value: 800 },
      })
      fireEvent.load(tilePhoto)
      fireEvent.click(viewButton())
      const dialog = await screen.findByRole('dialog', { name: 'Rasel Miah' })
      const photo = dialog.querySelector('img')!
      expect(photo).toHaveStyle({ width: '560px' })

      Object.defineProperty(window, 'innerWidth', { value: 390 })
      act(() => window.dispatchEvent(new Event('resize')))
      expect(photo).toHaveStyle({ width: '342px' })
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: initialWidth })
    }
  })

  it('opens the full view on a tap without the hover enlargement, and Escape dismisses it', async () => {
    wrap(WITH_PHOTO)
    fireEvent.pointerEnter(viewButton(), { pointerType: 'touch' })
    fireEvent.pointerDown(viewButton(), { pointerType: 'touch' })
    act(() => viewButton().focus())
    fireEvent.click(viewButton())
    await screen.findByRole('dialog', { name: 'Rasel Miah' })
    expect(peek()).toBeNull()

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('keeps the camera button an upload: its click opens the file picker, not the photo', async () => {
    caps.add('employees.edit')
    const pick = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
    wrap(WITH_PHOTO)
    const camera = screen.getByRole('button', { name: 'Change photo' })
    fireEvent.pointerEnter(camera, { pointerType: 'mouse' })
    fireEvent.click(camera)

    expect(pick).toHaveBeenCalledTimes(1)
    // Give the hover-intent delay time to fire if the camera had started it.
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(peek()).toBeNull()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    pick.mockRestore()
  })

  it('keeps the enlargement open while the pointer moves from the tile onto it', async () => {
    wrap(WITH_PHOTO)
    fireEvent.pointerEnter(viewButton(), { pointerType: 'mouse' })
    await waitFor(() => expect(peek()).not.toBeNull())

    fireEvent.pointerLeave(viewButton(), { pointerType: 'mouse' })
    fireEvent.pointerEnter(peek()!, { pointerType: 'mouse' })
    // Well past the crossing grace delay.
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(peek()).not.toBeNull()
  })

  it.each([
    { destination: 'over the enlargement', clientX: 300, clientY: 250, staysOpen: true },
    { destination: 'outside both surfaces', clientX: 700, clientY: 250, staysOpen: false },
    { destination: 'on the camera overlapping the tile', clientX: 225, clientY: 305, staysOpen: false, overCamera: true },
  ])('waits for the entrance to finish when the pointer lands $destination', ({ clientX, clientY, staysOpen, overCamera }) => {
    vi.useFakeTimers()
    const entrance = { onfinish: null as (() => void) | null, cancel: vi.fn() }
    const exit = { onfinish: null as (() => void) | null, cancel: vi.fn() }
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'animate')
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      value: vi.fn().mockReturnValueOnce(entrance).mockReturnValueOnce(exit),
    })
    try {
      if (overCamera) caps.add('employees.edit')
      wrap(WITH_PHOTO)
      const tile = viewButton()
      vi.spyOn(tile, 'getBoundingClientRect').mockReturnValue(new DOMRect(150, 230, 80, 80))
      fireEvent.pointerEnter(tile, { pointerType: 'mouse' })
      act(() => vi.advanceTimersByTime(120)) // Hover intent
      const frame = peek()!
      vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(242, 218, 360, 410))
      expect(frame.style.pointerEvents).toBe('none')

      const target = overCamera ? screen.getByRole('button', { name: 'Change photo' }) : document.body
      fireEvent.pointerLeave(tile, { pointerType: 'mouse', relatedTarget: target })
      fireEvent(target, new MouseEvent('pointermove', { bubbles: true, clientX, clientY }))
      act(() => vi.advanceTimersByTime(121)) // Crossing grace, before the entrance finishes
      expect(peek()).toBeInTheDocument()
      expect(entrance.cancel).not.toHaveBeenCalled()

      act(() => entrance.onfinish!())
      if (staysOpen) {
        expect(peek()).toBeInTheDocument()
        expect(frame).not.toHaveClass('pointer-events-none')
        expect(frame.style.pointerEvents).toBe('')
      } else {
        expect(frame).toHaveClass('pointer-events-none')
        act(() => exit.onfinish!())
        expect(peek()).toBeNull()
      }
    } finally {
      if (original) Object.defineProperty(Element.prototype, 'animate', original)
      else Reflect.deleteProperty(Element.prototype, 'animate')
    }
  })

  it('closes the enlargement once the pointer has left both the tile and the enlargement', async () => {
    wrap(WITH_PHOTO)
    fireEvent.pointerEnter(viewButton(), { pointerType: 'mouse' })
    await waitFor(() => expect(peek()).not.toBeNull())
    fireEvent.pointerLeave(viewButton(), { pointerType: 'mouse' })
    fireEvent.pointerEnter(peek()!, { pointerType: 'mouse' })

    fireEvent.pointerLeave(peek()!, { pointerType: 'mouse' })
    await waitFor(() => expect(peek()).toBeNull())
  })

  it('keeps the camera clear of the open enlargement, and its click still uploads', async () => {
    caps.add('employees.edit')
    const pick = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
    wrap(WITH_PHOTO)
    // The camera sits on the tile's bottom-end corner; give the tile a real box.
    vi.spyOn(viewButton(), 'getBoundingClientRect').mockReturnValue(new DOMRect(150, 230, 80, 80))
    fireEvent.pointerEnter(viewButton(), { pointerType: 'mouse' })
    await waitFor(() => expect(peek()).not.toBeNull())
    expect(parseFloat(peek()!.style.left)).toBeGreaterThan(230)

    const camera = screen.getByRole('button', { name: 'Change photo' })
    fireEvent.pointerLeave(viewButton(), { pointerType: 'mouse' })
    fireEvent.pointerEnter(camera, { pointerType: 'mouse' })
    fireEvent.click(camera)

    expect(pick).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    pick.mockRestore()
  })

  it('offers no preview for an employee without a photo', async () => {
    wrap(EMPLOYEE)
    expect(screen.queryByRole('button', { name: /View photo/ })).not.toBeInTheDocument()
    fireEvent.pointerEnter(screen.getByText('RM'), { pointerType: 'mouse' })
    fireEvent.click(screen.getByText('RM'))
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(peek()).toBeNull()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('EmployeeIdCard — document & leave action capabilities', () => {
  it('hides Create document, Add leave, and the empty action bar for a user with only employees.view', () => {
    caps.add('employees.view')
    wrap(EMPLOYEE)

    expect(screen.queryByRole('button', { name: 'Create document' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add leave' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('employee-card-actions')).not.toBeInTheDocument()
  })

  it('requires both documents.generate and books.view for Create document', () => {
    caps.add('employees.view')
    caps.add('documents.generate')
    wrap(EMPLOYEE)

    expect(screen.queryByRole('button', { name: 'Create document' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add leave' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('employee-card-actions')).not.toBeInTheDocument()
  })

  it('shows Create document and hides Add leave without books.service.Leave Application Form', () => {
    caps.add('documents.generate')
    caps.add('books.view')
    const onGenerate = vi.fn()
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <EmployeeIdCard
          employee={EMPLOYEE}
          onEdit={vi.fn()}
          onAddLeave={vi.fn()}
          onGenerate={onGenerate}
          onTimesheet={vi.fn()}
        />
      </QueryClientProvider>,
    )

    expect(screen.getByTestId('employee-card-actions')).toBeInTheDocument()
    const createDoc = screen.getByRole('button', { name: 'Create document' })
    expect(createDoc).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add leave' })).not.toBeInTheDocument()

    fireEvent.click(createDoc)
    expect(onGenerate).toHaveBeenCalledTimes(1)
  })

  it('shows both Create document and Add leave when all required capabilities are granted', () => {
    caps.add('documents.generate')
    caps.add('books.view')
    caps.add('books.service.Leave Application Form')
    const onGenerate = vi.fn()
    const onAddLeave = vi.fn()
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <EmployeeIdCard
          employee={EMPLOYEE}
          onEdit={vi.fn()}
          onAddLeave={onAddLeave}
          onGenerate={onGenerate}
          onTimesheet={vi.fn()}
        />
      </QueryClientProvider>,
    )

    expect(screen.getByTestId('employee-card-actions')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Create document' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add leave' }))
    expect(onGenerate).toHaveBeenCalledTimes(1)
    expect(onAddLeave).toHaveBeenCalledTimes(1)
  })
})
