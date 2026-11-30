/**
 * The checks panel: blocking, warnings, then roster movement (UI spec §16.4,
 * §16.5).
 *
 * The load-bearing fact this file pins: `warnings` is recomputed live even on a
 * sealed month, so an `Issue.employee_id` may name someone with NO row in the
 * same payload. Nothing here joins an issue to a row.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import i18n from 'i18next'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { TimesheetDesignationRead } from '@/lib/api'
import { useCapabilities } from '@/lib/useCapabilities'

import { ChecksPanel, type ChecksFixes } from './ChecksPanel'

vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: vi.fn() }))

function wrap(ui: React.ReactNode, qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  // The panels link to the employee record now (UI spec §9), so the wrapper
  // needs a router — the navigating-page pattern from
  // components/employees/EmployeeActivitySection.test.tsx:112-118.
  return (
    <MemoryRouter>
      <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
    </MemoryRouter>
  )
}

function renderPanel(ui: React.ReactNode) {
  return render(wrap(ui))
}

const props = {
  blocking: [
    { employee_id: 'G7099', kind: 'no_designation', detail: 'G7099 NAWAF AL BALUSHI', count: null },
  ],
  warnings: [],
  // `joined` and `leaving` are derived by TimesheetPage from `rows`, not sent.
  joined: [
    { employee_id: 'G7176', name_en: 'FAISAL AKRAM JAVED', day: 10, confirmed: false },
  ],
  leaving: [
    { employee_id: 'G7141', name_en: 'MD RASEL HOWLADER', day: 17, confirmed: true },
  ],
  // `removed` is Task 3's `Removed`, including `year`.
  removed: [
    {
      employee_id: 'G7169',
      name_en: 'SURESH BABU PILLAI',
      last_day: 17,
      month: 6,
      year: 2026,
      end_date: '2026-06-17',
    },
  ],
  month: 7,
  year: 2026,
  postCount: 249,
  rowCount: 249,
  closed: false,
  canEdit: true,
  // Who has a row on the sheet on screen. A finding may name somebody who has
  // none — the whole reason this arrives as a set rather than as a join.
  rosterEmployeeIds: new Set(['G7099', 'G7176', 'G7141']),
  onAcknowledge: vi.fn(),
  onShowRow: vi.fn(),
}

const OVERFLOW = {
  employee_id: '',
  kind: 'stat_overflow',
  detail: 'Sample overflow',
  count: 38,
  suggested_post_count: 247,
}
const MISSING_DESIGNATION = {
  employee_id: 'TEST-JOINER',
  kind: 'no_designation',
  detail: 'The test joiner needs a designation.',
}
const MISSING_NATIONALITY = {
  employee_id: 'TEST-NATIONALITY',
  kind: 'no_nationality',
  detail: 'The test nationality is not recognised.',
}
const LEAVE_WARNING = {
  employee_id: 'TEST-LEAVE',
  kind: 'overlapping_leave',
  detail: 'Sample overlapping leave.',
  leave_id: 42,
}
const GUARD: TimesheetDesignationRead = {
  id: 21,
  name_en: 'Test guard',
  name_ar: 'حارس',
  rank_order: 2,
  sheet: 'main',
  active: true,
  system_key: null,
}
const DRIVER: TimesheetDesignationRead = {
  ...GUARD, id: 22, name_en: 'Test driver', name_ar: 'سائق', rank_order: 1, sheet: 'drivers',
}
const INACTIVE: TimesheetDesignationRead = {
  ...GUARD, id: 23, name_en: 'Inactive designation', active: false,
}

function checksFixes(overrides: Partial<ChecksFixes> = {}): ChecksFixes {
  return {
    designations: [GUARD, DRIVER],
    designationFixAvailable: true,
    onAssignDesignation: vi.fn().mockResolvedValue(undefined),
    onSetPostCount: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

function grant(...ids: string[]): void {
  const capabilities = new Set(ids)
  vi.mocked(useCapabilities).mockReturnValue({
    capabilities,
    isLoading: false,
    has: (id) => capabilities.has(id),
  })
}

describe('ChecksPanel', () => {
  beforeEach(() => grant())

  it('states the starting point of a mid-month joiner and acknowledges it', async () => {
    const onAcknowledge = vi.fn()
    renderPanel(<ChecksPanel {...props} onAcknowledge={onAcknowledge} />)
    // UI spec §16.4's sentence template is "Started on day {N} of {Month} —
    // days 1–{N-1} are NG until you say otherwise". This fixture joins on day 10.
    expect(await screen.findByText(/days 1–9 are NG/i)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /confirm starting point/i }))
    expect(onAcknowledge).toHaveBeenCalledWith('G7176')
  })

  it('says who left and that he is off the next sheet', async () => {
    renderPanel(<ChecksPanel {...props} />)
    expect(await screen.findByText(/off next month's sheet/i)).toBeInTheDocument()
  })

  it('says who was removed and why', async () => {
    renderPanel(<ChecksPanel {...props} />)
    expect(await screen.findByText(/SURESH BABU PILLAI/)).toBeInTheDocument()
    expect(
      screen.getByText(/not on this month's attendance sheet or statistics/i),
    ).toBeInTheDocument()
  })

  it('localises the blocking kind and keeps the server\u2019s own detail beside it', async () => {
    renderPanel(<ChecksPanel {...props} />)
    // `kind` is the stable machine string; the panel owns the words.
    expect(await screen.findByText(/no designation/i)).toBeInTheDocument()
    expect(screen.getByText('G7099 NAWAF AL BALUSHI')).toBeInTheDocument()
    expect(screen.queryByText('no_designation')).not.toBeInTheDocument()
  })

  it('localises the month-level overflow count without employee actions', async () => {
    renderPanel(
      <ChecksPanel
        {...props}
        blocking={[
          { employee_id: '', kind: 'stat_overflow', detail: 'Server detail', count: 12 },
        ]}
      />,
    )
    const issue = within(await screen.findByTestId('check-issue-month-stat_overflow-0'))
    expect(issue.getByText('Leave does not fit below the line')).toBeInTheDocument()
    expect(
      issue.getByText('12 leave days do not fit below the line. Lower the post count.'),
    ).toBeInTheDocument()
    expect(issue.queryByText('Server detail')).not.toBeInTheDocument()
    expect(issue.queryByRole('link', { name: /open record/i })).not.toBeInTheDocument()
    expect(issue.queryByRole('button', { name: /show row/i })).not.toBeInTheDocument()
  })

  it('sets the suggested post count from the issue and waits for the change to finish', async () => {
    let finish!: () => void
    const onSetPostCount = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const user = userEvent.setup()
    renderPanel(<ChecksPanel {...props} blocking={[OVERFLOW]} fixes={checksFixes({ onSetPostCount })} />)

    const finding = within(screen.getByTestId('check-issue-month-stat_overflow-0'))
    const fix = finding.getByRole('button', { name: 'Set post count to 247' })
    expect(fix).toHaveAccessibleDescription(
      'Rows 248–249 move below the line. This makes room for 38 more leave days.',
    )
    await user.click(fix)
    expect(onSetPostCount).toHaveBeenCalledWith(247)
    expect(fix).toHaveAttribute('aria-busy', 'true')
    await user.click(fix)
    expect(onSetPostCount).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    expect(fix).not.toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('group', { name: 'Checks' })).toHaveFocus()
  })

  it('does not offer an overflow fix without fix callbacks', () => {
    renderPanel(<ChecksPanel {...props} blocking={[OVERFLOW]} />)
    expect(screen.queryByRole('button', { name: /set post count/i })).not.toBeInTheDocument()
  })

  it.each([undefined, null, 249, 250])('does not offer a post count of %s', (suggestion) => {
    renderPanel(
      <ChecksPanel
        {...props}
        fixes={checksFixes()}
        blocking={[{ ...OVERFLOW, suggested_post_count: suggestion }]}
      />,
    )
    expect(screen.queryByRole('button', { name: /set post count/i })).not.toBeInTheDocument()
  })

  it('explains when even zero posts above the line cannot fit the leave', () => {
    renderPanel(
      <ChecksPanel
        {...props}
        fixes={checksFixes()}
        blocking={[{ ...OVERFLOW, suggested_post_count: null }]}
      />,
    )
    expect(screen.getByTestId('check-issue-month-stat_overflow-0')).toHaveTextContent(
      '38 leave days do not fit below the line. Lowering the post count, even to 0, cannot make room for all of them.',
    )
  })

  it('offers a zero post count and describes the single row that moves', async () => {
    const onSetPostCount = vi.fn().mockResolvedValue(undefined)
    renderPanel(
      <ChecksPanel
        {...props}
        postCount={1}
        fixes={checksFixes({ onSetPostCount })}
        blocking={[{ ...OVERFLOW, count: 1, suggested_post_count: 0 }]}
      />,
    )
    const fix = screen.getByRole('button', { name: 'Set post count to 0' })
    expect(fix).toHaveAccessibleDescription(
      'Row 1 moves below the line. This makes room for 1 more leave day.',
    )
    await userEvent.click(fix)
    expect(onSetPostCount).toHaveBeenCalledWith(0)
  })

  it('offers both kinds of replacement and the active catalog, and assigns the chosen designation', async () => {
    const user = userEvent.setup()
    const onAssignDesignation = vi.fn().mockResolvedValue(undefined)
    const removed = {
      employee_id: 'TEST-REMOVED', name_en: 'Test former guard', last_day: 17,
      month: 6, year: 2026, end_date: '2026-06-17', designation_id: GUARD.id, designation_en: GUARD.name_en,
    }
    const leaving = {
      employee_id: 'TEST-LEAVING', name_en: 'Test departing driver', day: 17,
      confirmed: true, designation_id: DRIVER.id, designation_en: DRIVER.name_en,
    }
    renderPanel(
      <ChecksPanel
        {...props}
        blocking={[MISSING_DESIGNATION]}
        removed={[removed, { ...removed, employee_id: 'TEST-INACTIVE', name_en: 'Test inactive', designation_id: INACTIVE.id }]}
        leaving={[leaving, { ...leaving, employee_id: 'TEST-UNKNOWN', name_en: 'Test unknown', designation_id: 99 }]}
        fixes={checksFixes({ designations: [GUARD, INACTIVE, DRIVER], onAssignDesignation })}
      />,
    )

    const trigger = screen.getByRole('button', { name: 'Assign designation' })
    await user.click(trigger)
    const popover = within(screen.getByRole('menu', { name: 'Assign designation' }))
    const replacements = within(popover.getByRole('group', { name: 'Replace someone who left' }))
    expect(replacements.getAllByRole('menuitem')).toHaveLength(2)
    expect(replacements.getByRole('menuitem', { name: 'Test former guard · Test guard' })).toBeInTheDocument()
    expect(replacements.getByRole('menuitem', { name: 'Test departing driver · Test driver' })).toBeInTheDocument()
    expect(popover.queryByRole('menuitem', { name: /inactive|unknown/i })).not.toBeInTheDocument()
    expect(within(popover.getByRole('group', { name: 'All staff' })).getByRole('menuitem', { name: 'Test guard' })).toBeInTheDocument()
    expect(within(popover.getByRole('group', { name: 'Drivers' })).getByRole('menuitem', { name: 'Test driver' })).toBeInTheDocument()

    await user.click(replacements.getByRole('menuitem', { name: 'Test departing driver · Test driver' }))
    expect(onAssignDesignation).toHaveBeenCalledWith('TEST-JOINER', DRIVER.id)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Checks' })).toHaveFocus()
  })

  it('opens and navigates the designation menu by arrow keys, then restores focus on Escape', async () => {
    const user = userEvent.setup()
    renderPanel(<ChecksPanel {...props} blocking={[MISSING_DESIGNATION]} fixes={checksFixes()} />)

    const trigger = screen.getByRole('button', { name: 'Assign designation' })
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    const guard = screen.getByRole('menuitem', { name: 'Test guard' })
    const driver = screen.getByRole('menuitem', { name: 'Test driver' })
    expect(guard).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(driver).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(guard).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('keeps the focused designation menu open when an earlier issue clears', async () => {
    const user = userEvent.setup()
    const first = { ...MISSING_DESIGNATION, employee_id: 'TEST-FIRST' }
    const fixes = checksFixes()
    const qc = new QueryClient()
    const { rerender } = render(wrap(
      <ChecksPanel {...props} blocking={[first, MISSING_DESIGNATION, OVERFLOW]} fixes={fixes} />,
      qc,
    ))
    const secondLine = within(screen.getByTestId('check-issue-TEST-JOINER-no_designation-1'))
    await user.click(secondLine.getByRole('button', { name: 'Assign designation' }))
    const menu = screen.getByRole('menu', { name: 'Assign designation' })
    const choice = within(menu).getByRole('menuitem', { name: 'Test guard' })
    expect(choice).toHaveFocus()

    rerender(wrap(<ChecksPanel {...props} blocking={[MISSING_DESIGNATION, OVERFLOW]} fixes={fixes} />, qc))

    expect(menu).toBeInTheDocument()
    expect(choice).toHaveFocus()
  })

  it('keeps the post-count fix pending when the overflow count changes mid-save', async () => {
    const user = userEvent.setup()
    const onSetPostCount = vi.fn(() => new Promise(() => {}))
    const fixes = checksFixes({ onSetPostCount })
    const qc = new QueryClient()
    const { rerender } = render(wrap(<ChecksPanel {...props} blocking={[OVERFLOW]} fixes={fixes} />, qc))
    await user.click(screen.getByRole('button', { name: 'Set post count to 247' }))
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeInTheDocument()

    rerender(wrap(
      <ChecksPanel
        {...props}
        blocking={[{ ...OVERFLOW, detail: 'Other overflow', count: 30, suggested_post_count: 248 }]}
        fixes={fixes}
      />,
      qc,
    ))

    expect(screen.getByRole('button', { name: 'Saving…' })).toBeInTheDocument()
  })

  it('shows Arabic subtitles for the catalog and both kinds of replacement in the RTL designation menu', async () => {
    const originalDir = document.documentElement.dir
    try {
      await i18n.changeLanguage('ar')
      document.documentElement.dir = 'rtl'
      const user = userEvent.setup()
      renderPanel(
        <ChecksPanel
          {...props}
          blocking={[MISSING_DESIGNATION]}
          removed={[{
            employee_id: 'TEST-REMOVED', name_en: 'Test former guard', last_day: 17,
            month: 6, year: 2026, end_date: '2026-06-17',
            designation_id: GUARD.id, designation_ar: 'حارس سابق',
          }]}
          leaving={[{
            employee_id: 'TEST-LEAVING', name_en: 'Test departing driver', day: 17, confirmed: true,
            designation_id: DRIVER.id, designation_ar: 'سائق مغادر',
          }]}
          fixes={checksFixes()}
        />,
      )

      const label = i18n.t('timesheet.fix.assignDesignation')
      await user.click(screen.getByRole('button', { name: label }))
      const menu = screen.getByRole('menu', { name: label })
      expect(menu).toHaveAttribute('dir', 'rtl')
      expect(within(menu).getByText('حارس')).toHaveAttribute('lang', 'ar')
      const replacements = within(within(menu).getByRole('group', { name: i18n.t('timesheet.fix.replaceDesignation') }))
      expect(replacements.getByText('حارس سابق')).toHaveAttribute('lang', 'ar')
      expect(replacements.getByText('سائق مغادر')).toHaveAttribute('lang', 'ar')
    } finally {
      await act(async () => { await i18n.changeLanguage('en') })
      document.documentElement.dir = originalDir
    }
  })

  it.each([undefined, checksFixes({ designationFixAvailable: false })])(
    'hides the designation action with unavailable fixes (%#)',
    (fixes) => {
      renderPanel(<ChecksPanel {...props} blocking={[MISSING_DESIGNATION]} fixes={fixes} />)
      expect(screen.queryByRole('button', { name: 'Assign designation' })).not.toBeInTheDocument()
    },
  )

  it('offers the inline nationality picker with employee edit access even without a row to jump to', () => {
    grant('employees.edit')
    renderPanel(<ChecksPanel {...props} blocking={[MISSING_NATIONALITY]} fixes={checksFixes()} />)
    const finding = within(screen.getByTestId('check-issue-TEST-NATIONALITY-no_nationality-0'))
    expect(finding.getByRole('button', { name: 'Set nationality' })).toBeInTheDocument()
    expect(finding.queryByRole('button', { name: 'Show row' })).not.toBeInTheDocument()
  })

  it('keeps the nationality hint instead of a picker without employee edit access', () => {
    renderPanel(<ChecksPanel {...props} blocking={[MISSING_NATIONALITY]} fixes={checksFixes()} />)
    expect(screen.queryByRole('button', { name: 'Set nationality' })).not.toBeInTheDocument()
    expect(screen.getByText('Ask someone who can edit employees to set it')).toBeInTheDocument()
  })

  it('links a live leave warning even on a closed read-only month with leave view access', () => {
    grant('leaves.view')
    renderPanel(
      <ChecksPanel
        {...props}
        closed
        canEdit={false}
        warnings={[LEAVE_WARNING, { ...LEAVE_WARNING, kind: 'deleted_leave', leave_id: null }]}
      />,
    )
    expect(screen.getByRole('link', { name: 'Open leave' })).toHaveAttribute('href', '/leaves?open=42')
  })

  it('does not link a leave without leave view access', () => {
    renderPanel(<ChecksPanel {...props} warnings={[LEAVE_WARNING]} fixes={checksFixes()} />)
    expect(screen.queryByRole('link', { name: 'Open leave' })).not.toBeInTheDocument()
  })

  it.each([
    { canEditEmployees: true, closed: false },
    { canEditEmployees: false, closed: false },
    { canEditEmployees: true, closed: true },
    { canEditEmployees: false, closed: true },
  ])('guides nationality repair only on open months (employee edit: $canEditEmployees, closed: $closed)', ({
    canEditEmployees,
    closed,
  }) => {
    if (canEditEmployees) grant('employees.edit')
    const detail = 'NAWAF AL BALUSHI: nationality "unknown" is not a recognised country.'
    renderPanel(
      <ChecksPanel
        {...props}
        closed={closed}
        blocking={[{ employee_id: 'G7099', kind: 'no_nationality', detail }]}
      />,
    )

    const finding = within(screen.getByTestId('check-issue-G7099-no_nationality-0'))
    expect(finding.getByText('Nationality not recognised')).toBeInTheDocument()
    expect(finding.getByText(detail)).toBeInTheDocument()
    expect(finding.queryByText("Choose this employee's country") !== null).toBe(!closed && canEditEmployees)
    expect(finding.queryByText('Ask someone who can edit employees to set it') !== null).toBe(
      !closed && !canEditEmployees,
    )
  })

  it('keeps duplicate employee and issue kinds addressable by ordinal', async () => {
    renderPanel(
      <ChecksPanel
        {...props}
        blocking={[
          { employee_id: 'G7099', kind: 'no_designation', detail: 'First detail', count: null },
          { employee_id: 'G7099', kind: 'no_designation', detail: 'Second detail', count: null },
        ]}
        joined={[]}
        leaving={[]}
        removed={[]}
      />,
    )
    expect(await screen.findByTestId('check-issue-G7099-no_designation-0')).toBeInTheDocument()
    expect(screen.getByTestId('check-issue-G7099-no_designation-1')).toBeInTheDocument()
  })


  /**
   * `MonthGrid.warnings` is recomputed live even on a closed month, so
   * `departed_but_active` is deliberately reported for people with no row at
   * all. The panel is keyed by employee and must render the finding whole.
   */
  it('renders an issue whose employee has no row in the grid', async () => {
    renderPanel(
      <ChecksPanel
        {...props}
        // Nobody on this sheet either, so there is no row to jump to and the
        // finding is informational — which is what the assertions below pin.
        rosterEmployeeIds={new Set()}
        // Nobody in `joined` / `leaving` / `removed` and no row anywhere:
        // exactly the shape a live recompute produces after the seal.
        warnings={[
          {
            employee_id: 'G6001',
            kind: 'departed_but_active',
            detail: 'OMAR SAEED finished on 2026-05-31 but is still Active.',
            count: null,
          },
        ]}
        joined={[]}
        leaving={[]}
        removed={[]}
      />,
    )
    // The server's own sentence, whole, with no row anywhere to hang it on.
    expect(
      await screen.findByText('OMAR SAEED finished on 2026-05-31 but is still Active.'),
    ).toBeInTheDocument()
    expect(screen.getByText('G6001')).toBeInTheDocument()
    expect(screen.getByText('Departed but still active')).toBeInTheDocument()
    // Not offered a `Show row` it cannot honour.
    expect(screen.queryByRole('button', { name: /show row/i })).not.toBeInTheDocument()
  })

  it('shows the row of a mid-month joiner', async () => {
    const onShowRow = vi.fn()
    renderPanel(<ChecksPanel {...props} onShowRow={onShowRow} />)
    const line = await screen.findByTestId('check-joined-G7176')
    await userEvent.click(within(line).getByRole('button', { name: /show row/i }))
    expect(onShowRow).toHaveBeenCalledWith('G7176')
  })

  /**
   * The two actions on one finding are separate CONTROLS, not one control with
   * two meanings: the row jump moves the sheet, the record link leaves the
   * page. Nested, either gesture would fire the other — a click on `Show row`
   * inside a `<Link>` navigates away from the month it was meant to scroll.
   */
  it('jumps to the row of a finding whose man is on this sheet', async () => {
    const onShowRow = vi.fn()
    renderPanel(<ChecksPanel {...props} onShowRow={onShowRow} />)
    const line = await screen.findByTestId('check-issue-G7099-no_designation-0')

    await userEvent.click(within(line).getByRole('button', { name: /G7099/ }))
    expect(onShowRow).toHaveBeenCalledWith('G7099')
    await userEvent.click(within(line).getByRole('button', { name: /show row/i }))
    expect(onShowRow).toHaveBeenCalledTimes(2)

    const profile = within(line).getByRole('link', { name: /open record/i })
    expect(profile).toHaveAttribute('href', '/employees/G7099')
    expect(profile.querySelector('button')).toBeNull()
    expect(within(line).getByRole('button', { name: /show row/i }).closest('a')).toBeNull()
  })

  it('leaves a finding with no row on this sheet informational', async () => {
    const onShowRow = vi.fn()
    renderPanel(
      <ChecksPanel
        {...props}
        blocking={[]}
        warnings={[
          {
            employee_id: 'G6001',
            kind: 'departed_but_active',
            detail: 'OMAR SAEED is still Active.',
            count: null,
          },
        ]}
        joined={[]}
        leaving={[]}
        onShowRow={onShowRow}
      />,
    )
    const line = await screen.findByTestId('check-issue-G6001-departed_but_active-0')
    // No jump it cannot honour, and the route to the person still there.
    expect(within(line).queryByRole('button')).not.toBeInTheDocument()
    expect(within(line).getByRole('link', { name: /open record/i })).toHaveAttribute(
      'href',
      '/employees/G6001',
    )
  })

  /**
   * `start-ack` is `timesheet.edit` and the backend ALLOWS it on a closed
   * month: accepting a starting point changes no cell, so it is not a
   * correction to a sealed workbook.
   */
  it('still confirms a starting point on a closed month', async () => {
    const onAcknowledge = vi.fn()
    renderPanel(<ChecksPanel {...props} closed onAcknowledge={onAcknowledge} />)
    await userEvent.click(
      await screen.findByRole('button', { name: /confirm starting point/i }),
    )
    expect(onAcknowledge).toHaveBeenCalledWith('G7176')
  })

  it('offers no confirmation to a read-only operator', async () => {
    renderPanel(<ChecksPanel {...props} canEdit={false} />)
    expect(await screen.findByText(/days 1–9 are NG/i)).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /confirm starting point/i }),
    ).not.toBeInTheDocument()
  })

  it('says the starting point is already accepted instead of asking again', async () => {
    renderPanel(
      <ChecksPanel
        {...props}
        joined={[{ employee_id: 'G7176', name_en: 'FAISAL AKRAM JAVED', day: 10, confirmed: true }]}
      />,
    )
    expect(await screen.findByText(/starting point confirmed/i)).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /confirm starting point/i }),
    ).not.toBeInTheDocument()
  })

  /**
   * A kind nobody has translated falls back to the server's own sentence — so
   * the muted detail beside it must NOT render, or the same sentence is printed
   * twice side by side in exactly the case the fallback exists for.
   */
  it('prints an untranslated kind\u2019s sentence once, not twice', async () => {
    renderPanel(
      <ChecksPanel
        {...props}
        blocking={[
          {
            employee_id: 'G7099',
            kind: 'brand_new_kind',
            detail: 'Something the UI has never heard of.',
            count: null,
          },
        ]}
      />,
    )
    expect(
      await screen.findAllByText('Something the UI has never heard of.'),
    ).toHaveLength(1)
    expect(screen.queryByText(/timesheet\.issues/)).not.toBeInTheDocument()
  })

  /**
   * UI spec §9: the rows link to the employee that fixes it. A record link, not
   * a grid row — which is why it works for an issue naming somebody with no row.
   */
  it('routes employee findings to the record, row or no row', async () => {
    renderPanel(
      <ChecksPanel
        {...props}
        warnings={[
          {
            employee_id: 'G6001',
            kind: 'departed_but_active',
            detail: 'OMAR SAEED is still Active.',
            count: null,
          },
        ]}
      />,
    )
    const links = await screen.findAllByRole('link', { name: /open record/i })
    const targets = links.map((a) => a.getAttribute('href'))
    expect(targets).toContain('/employees/G7099')
    // The employee with NO row on this sheet still gets a route.
    expect(targets).toContain('/employees/G6001')
  })

  it('says every check passed when there is nothing to fix', async () => {
    renderPanel(<ChecksPanel {...props} blocking={[]} warnings={[]} />)
    expect(await screen.findByText(/every check passed/i)).toBeInTheDocument()
  })
})
