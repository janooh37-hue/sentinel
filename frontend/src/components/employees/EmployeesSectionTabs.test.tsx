/**
 * EmployeesSectionTabs — the Employees section switcher.
 *
 * Behaviours pinned here:
 *   1. Directory and Attendance link to their routes and the active tab is
 *      marked with aria-current="page".
 *   2. The attention badge appears only when there is something to decide.
 *   3. Attendance and Company statistics require both roster capabilities.
 *   4. Company statistics follows Time Sheet, which needs `timesheet.view`.
 *   5. Every tab carries ONE language — the Arabic build renders Arabic labels
 *      with no English companion beside them.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const hasCapability = vi.fn<(cap: string) => boolean>()

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: new Set<string>(),
    isLoading: false,
    has: hasCapability,
  }),
}))

// Both bundles, because one case asserts the Arabic labels themselves: the
// global test setup registers English only.
import i18n from '@/lib/i18n'

import { EmployeesSectionTabs } from './EmployeesSectionTabs'

function renderTabs(
  props: React.ComponentProps<typeof EmployeesSectionTabs> = {},
  at = '/employees',
) {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <EmployeesSectionTabs {...props} />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  hasCapability.mockReturnValue(true)
})

describe('EmployeesSectionTabs', () => {
  // Queried by href, not by label: whether i18n resolves real copy or echoes
  // keys depends on which other suites ran first, and the route is the contract.
  const linkTo = (href: string): HTMLElement | undefined =>
    screen.getAllByRole('link').find((link) => link.getAttribute('href') === href)

  it('links both destinations and marks the active one', () => {
    renderTabs({ attentionCount: null }, '/employees/attendance')

    expect(linkTo('/employees')).toBeDefined()
    const attendance = linkTo('/employees/attendance')
    expect(attendance).toBeDefined()
    // NavLink owns aria-current: the route is the active tab.
    expect(attendance).toHaveAttribute('aria-current', 'page')
  })

  it('shows the attention count only when there is one', () => {
    const { unmount } = renderTabs({ attentionCount: 20 })
    expect(screen.getByTestId('attendance-attention-badge')).toHaveTextContent('20')
    unmount()

    renderTabs({ attentionCount: null })
    expect(screen.queryByTestId('attendance-attention-badge')).not.toBeInTheDocument()
  })

  it('hides a zero count rather than advertising nothing to do', () => {
    renderTabs({ attentionCount: 0 })
    expect(screen.queryByTestId('attendance-attention-badge')).not.toBeInTheDocument()
  })

  it.each(['workforce.people.view', 'workforce.attendance.review'])(
    'hides Attendance, its badge, and Company statistics without %s',
    (denied) => {
      hasCapability.mockImplementation((cap) => cap !== denied)

      renderTabs({ attentionCount: 5 })

      expect(linkTo('/employees')).toBeDefined()
      expect(linkTo('/employees/attendance')).toBeUndefined()
      expect(linkTo('/employees/company-stats')).toBeUndefined()
      expect(screen.queryByTestId('attendance-attention-badge')).not.toBeInTheDocument()
    },
  )

  it('links ORG-tree and marks it active on its own route', () => {
    renderTabs({}, '/employees/org-tree')

    const orgTree = linkTo('/employees/org-tree')
    expect(orgTree).toBeDefined()
    expect(orgTree).toHaveAttribute('aria-current', 'page')
    // Sibling sections stay reachable from it.
    expect(linkTo('/employees')).toBeDefined()
    expect(linkTo('/duty-locations')).toBeDefined()
  })

  it('marks Duty Locations active on its own route', () => {
    renderTabs({}, '/duty-locations')

    expect(linkTo('/duty-locations')).toHaveAttribute('aria-current', 'page')
    expect(linkTo('/employees')).not.toHaveAttribute('aria-current')
    expect(linkTo('/employees/org-tree')).toBeDefined()
  })

  it.each(['documents.generate', 'documents.duty_transfer'])(
    'hides Duty Locations without %s even with cover access',
    (denied) => {
      hasCapability.mockImplementation((cap) => cap !== denied)
      renderTabs()
      expect(linkTo('/duty-locations')).toBeUndefined()
      expect(linkTo('/employees')).toBeDefined()
    },
  )

  it('hides Duty Locations for a cover-only supervisor without permanent transfers', () => {
    hasCapability.mockImplementation((cap) => cap === 'workforce.duty_cover.manage')
    renderTabs({}, '/employees')
    expect(linkTo('/duty-locations')).toBeUndefined()
  })

  it('hides ORG-tree without employees.view', () => {
    hasCapability.mockImplementation((cap) => cap !== 'employees.view')

    renderTabs({})

    expect(linkTo('/employees/org-tree')).toBeUndefined()
    expect(linkTo('/employees')).toBeDefined()
  })

  it('orders Company statistics after Time Sheet and renders one language per tab', () => {
    renderTabs({}, '/employees/company-stats')

    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '/employees',
      '/employees/attendance',
      '/employees/org-tree',
      '/duty-locations',
      '/employees/timesheet',
      '/employees/company-stats',
    ])
    expect(linkTo('/employees/company-stats')).toHaveAttribute('aria-current', 'page')
    // The bilingual companion spans are gone, so nothing inside the switcher
    // declares the opposite direction and nothing needs bidi isolation.
    expect(document.querySelector('[dir="rtl"]')).toBeNull()
  })

  it('hides Time Sheet without timesheet.view', () => {
    const { unmount } = renderTabs({}, '/employees')
    expect(linkTo('/employees/timesheet')).toBeDefined()
    unmount()

    hasCapability.mockImplementation((cap) => cap !== 'timesheet.view')
    renderTabs({}, '/employees')

    expect(linkTo('/employees/timesheet')).toBeUndefined()
    // Its allowed neighbour still renders, so this is the gate and not a
    // switcher that failed to mount.
    expect(linkTo('/duty-locations')).toBeDefined()
  })
})

describe('EmployeesSectionTabs (Arabic)', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('ar')
  })
  afterAll(async () => {
    await i18n.changeLanguage('en')
  })

  it('reveals a focused offscreen link without switching sections in RTL', () => {
    const { container } = renderTabs()
    container.dir = 'rtl'
    const bar = screen.getByRole('navigation')
    Object.defineProperties(bar, { clientWidth: { value: 320 }, scrollWidth: { value: 680 } })
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 650, 320, 44))
    const link = screen.getByRole('link', { name: 'كشف الحضور الشهري' })
    vi.spyOn(link, 'getBoundingClientRect').mockReturnValue(new DOMRect(-160, 650, 150, 44))
    link.focus()
    expect(bar.scrollLeft).toBe(-160)
    expect(link).toHaveFocus()
    expect(link).not.toHaveAttribute('aria-current')
  })

  it('labels the tabs in Arabic with no English companion', () => {
    renderTabs({}, '/employees/timesheet')

    expect(screen.getByText('كشف الحضور الشهري')).toBeInTheDocument()
    expect(screen.getByText('إحصائيات السرايا')).toBeInTheDocument()
    expect(screen.queryByText('Company statistics')).not.toBeInTheDocument()
    expect(screen.queryByText('Time Sheet')).not.toBeInTheDocument()
    // Attendance carried the companion span that made the tab bilingual; an
    // English leak beside the Arabic label is exactly what was removed.
    expect(screen.getByText('الحضور')).toBeInTheDocument()
    expect(screen.queryByText('Attendance')).not.toBeInTheDocument()
  })
})
