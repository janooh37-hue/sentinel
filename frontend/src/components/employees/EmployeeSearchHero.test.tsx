import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import i18n from 'i18next'
import { api, type EmployeeListItem } from '@/lib/api'
import ar from '@/locales/ar.json'
import { EmployeeSearchHero } from './EmployeeSearchHero'
import { activityEmployeeKey } from './employeeActivityModel'

vi.mock('@/lib/api', async (orig) => ({
  ...(await orig()),
  api: {
    listEmployees: vi.fn().mockResolvedValue({
      items: [
        { id: 'G3190', name_en: 'ABDULLA ALABRI', name_ar: 'عبدالله العبرى', status: 'Active', position: 'Guard', has_photo: false },
      ],
      total: 1,
    }),
  },
}))

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

describe('EmployeeSearchHero', () => {
  it('searches on typing and fires onSelect with the employee id', async () => {
    const onSelect = vi.fn()
    wrap(<EmployeeSearchHero onSelect={onSelect} onCreate={() => {}} onLeaveIds={new Set()} />)
    await userEvent.type(screen.getByRole('searchbox'), 'عبد')
    await waitFor(() => expect(screen.getByText(/G3190/)).toBeInTheDocument())
    await userEvent.click(screen.getByText(/G3190/))
    expect(onSelect).toHaveBeenCalledWith('G3190')
  })

  it('offers create from the empty state', async () => {
    const { api } = await import('@/lib/api')
    vi.mocked(api.listEmployees).mockResolvedValueOnce({ items: [], total: 0 } as never)
    const onCreate = vi.fn()
    wrap(<EmployeeSearchHero onSelect={() => {}} onCreate={onCreate} onLeaveIds={new Set()} />)
    await userEvent.type(screen.getByRole('searchbox'), 'zzz')
    await userEvent.click(await screen.findByRole('button', { name: /إنشاء ملف موظف جديد|Create a new employee file/ }))
    expect(onCreate).toHaveBeenCalled()
  })

  it('clears typed text from the clear button and hides it on an empty bar', async () => {
    wrap(<EmployeeSearchHero onSelect={() => {}} onCreate={() => {}} onLeaveIds={new Set()} />)
    expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument()
    await userEvent.type(screen.getByRole('searchbox'), 'abd')
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(screen.getByRole('searchbox')).toHaveValue('')
    expect(screen.getByRole('searchbox')).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument()
  })

  it('keeps the clear button while a selection is open and reports the clear', async () => {
    const onClear = vi.fn()
    wrap(<EmployeeSearchHero onSelect={() => {}} onCreate={() => {}} onLeaveIds={new Set()} compact onClear={onClear} />)
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(onClear).toHaveBeenCalledOnce()
  })
})

describe('EmployeeSearchHero transferred pill', () => {
  const transferred = {
    items: [
      {
        id: 'G3191',
        name_en: 'SALEM',
        name_ar: 'سالم',
        status: 'Transferred',
        end_date: '2026-08-15',
        transfer_site: 'Dubai',
        transfer_return_date: '2026-11-15',
        position: 'Guard',
        has_photo: false,
      },
    ],
    total: 1,
  }

  afterAll(async () => {
    await i18n.changeLanguage('en')
  })

  it('shows status, site and dates in English', async () => {
    const { api } = await import('@/lib/api')
    vi.mocked(api.listEmployees).mockResolvedValueOnce(transferred as never)
    wrap(<EmployeeSearchHero onSelect={() => {}} onCreate={() => {}} onLeaveIds={new Set()} />)
    await userEvent.type(screen.getByRole('searchbox'), 'sal')
    const pill = await screen.findByText(/Transferred/)
    expect(pill.textContent).toContain('Transferred')
    expect(pill.textContent).toContain('Dubai')
    expect(pill.textContent).toContain('15/08/2026')
    expect(pill.textContent).toContain('15/11/2026')
  })

  it('shows Arabic wording with no English status leak in Arabic', async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage('ar')
    const { api } = await import('@/lib/api')
    vi.mocked(api.listEmployees).mockResolvedValueOnce(transferred as never)
    wrap(<EmployeeSearchHero onSelect={() => {}} onCreate={() => {}} onLeaveIds={new Set()} />)
    await userEvent.type(screen.getByRole('searchbox'), 'سالم')
    const pill = await screen.findByText(/منقول/)
    expect(pill.textContent).toContain('Dubai')
    expect(pill.textContent).toContain('15/08/2026')
    expect(pill.textContent).toContain('15/11/2026')
    expect(pill.textContent).not.toContain('Transferred')
  })
})

describe('search match evidence', () => {
  const employee: EmployeeListItem = {
    id: 'G3210', former_ids: ['G3219', 'G4000'], name_en: 'Synthetic Person',
    name_ar: 'أَحْـمَد خالد جاسم', status: 'Active', department: null, position: '321 Coordinator',
    has_photo: false,
  }

  afterEach(async () => {
    await i18n.changeLanguage('en')
  })

  it.each(['en', 'ar'])('marks the original matching name and preserves selection in %s', async language => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage(language)
    vi.mocked(api.listEmployees).mockResolvedValueOnce({
      items: [employee], total: 1, limit: 30, offset: 0,
      matches: { G3210: [{ field: 'name_ar', kind: 'text', spans: [[0, 8], [14, 18]] }] },
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onSelect = vi.fn()
    render(
      <QueryClientProvider client={qc}>
        <EmployeeSearchHero onSelect={onSelect} onCreate={() => {}} onLeaveIds={new Set()} />
      </QueryClientProvider>,
    )
    await userEvent.type(screen.getByRole('searchbox'), 'احمد جاسم')
    const option = await screen.findByRole('option')
    const marks = [...option.querySelectorAll('mark')]
    expect(marks.map(mark => mark.textContent)).toEqual(['أَحْـمَد', 'جاسم'])
    expect(marks[0]?.closest('bdi')).toHaveTextContent('أَحْـمَد خالد جاسم')
    expect(marks[0]?.closest('bdi')?.parentElement).not.toHaveClass('truncate')
    if (language === 'en') expect(option).toHaveTextContent('Synthetic Person')
    else expect(option).not.toHaveTextContent('Synthetic Person')
    expect(api.listEmployees).toHaveBeenLastCalledWith({ q: 'احمد جاسم', include_matches: true, limit: 30 })
    await userEvent.keyboard('{ArrowDown}')
    expect(option).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(onSelect).toHaveBeenCalledWith('G3210')
    expect(qc.getQueryData(activityEmployeeKey('G3210'))).toEqual(employee)
  })

  it.each([['en', 'formerly'], ['ar', 'سابقًا']])(
    'marks actual current and former numbers, not initials or position, in %s',
    async (language, formerly) => {
      await i18n.changeLanguage(language)
      vi.mocked(api.listEmployees).mockResolvedValueOnce({
        items: [employee], total: 1, limit: 30, offset: 0,
        matches: { G3210: [
          { field: 'id', kind: 'text', spans: [[1, 4]] },
          { field: 'former_id', former_id: 'G3219', kind: 'text', spans: [[1, 4]] },
        ] },
      })
      wrap(<EmployeeSearchHero onSelect={() => {}} onCreate={() => {}} onLeaveIds={new Set()} />)
      await userEvent.type(screen.getByRole('searchbox'), '321')
      const option = await screen.findByRole('option')
      const marks = [...option.querySelectorAll('mark')]
      expect(marks.map(mark => mark.textContent)).toEqual(['321', '321'])
      expect(marks.map(mark => mark.closest('bdi')?.textContent)).toEqual(['G3210', 'G3219'])
      expect(option).toHaveTextContent(`${formerly} G3219`)
      expect(option).toHaveTextContent(`${formerly} G4000`)
    },
  )

  it('names each document source without marking unrelated text', async () => {
    vi.mocked(api.listEmployees).mockResolvedValueOnce({
      items: [employee], total: 1, limit: 30, offset: 0,
      matches: { G3210: [{ field: 'passport', kind: 'document' }, { field: 'uae_id', kind: 'wildcard' }] },
    })
    wrap(<EmployeeSearchHero onSelect={() => {}} onCreate={() => {}} onLeaveIds={new Set()} />)
    await userEvent.type(screen.getByRole('searchbox'), '321_')
    const option = await screen.findByRole('option')
    expect(option).toHaveTextContent('Passport number matched')
    expect(option).toHaveTextContent('Emirates ID number matched')
    expect(option.querySelector('mark')).toBeNull()
  })

  it('labels a fuzzy name without inventing a literal match', async () => {
    vi.mocked(api.listEmployees).mockResolvedValueOnce({
      items: [employee], total: 1, limit: 30, offset: 0,
      matches: { G3210: [{ field: 'name_en', kind: 'similar' }] },
    })
    wrap(<EmployeeSearchHero onSelect={() => {}} onCreate={() => {}} onLeaveIds={new Set()} />)
    await userEvent.type(screen.getByRole('searchbox'), 'Synthettic Person')
    const option = await screen.findByRole('option')
    expect(option).toHaveTextContent('Similar name')
    expect(option.querySelector('mark')).toBeNull()
  })

  it('lets a long Arabic name wrap beside a pending transfer when only the number matches', async () => {
    await i18n.changeLanguage('ar')
    const name = 'عبد الله العتيبي الكتبي الظاهري المازمي المحرزي السالم'
    vi.mocked(api.listEmployees).mockResolvedValueOnce({
      items: [{ ...employee, name_ar: name, pending_status: 'Transferred', end_date: '2026-12-30', transfer_site: 'مركز الواحة التجريبي للخدمات الإدارية والدعم التشغيلي' }],
      total: 1, limit: 30, offset: 0,
      matches: { G3210: [{ field: 'id', kind: 'text', spans: [[1, 4]] }] },
    })
    wrap(<EmployeeSearchHero onSelect={() => {}} onCreate={() => {}} onLeaveIds={new Set()} />)
    await userEvent.type(screen.getByRole('searchbox'), '321')
    const option = await screen.findByRole('option')
    const displayedName = screen.getByText(name)
    expect(displayedName.parentElement).not.toHaveClass('truncate')
    expect(displayedName.parentElement).toHaveClass('sm:truncate')
    expect(option).toHaveTextContent('مركز الواحة')
    expect([...option.querySelectorAll('mark')].map(mark => mark.textContent)).toEqual(['321'])
  })
})
