import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import i18n from 'i18next'
import React from 'react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FRIDAY_DUTY_MANAGE_CAP, FRIDAY_DUTY_VIEW_CAP } from '@/lib/fridayDutyAccess'
import type { FridayGroupsWrite, FridayPerson, FridaySummary, FridayWeek, FridayWrite } from '@/lib/fridayDutyApi'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import ar from '@/locales/ar.json'
import { FridayDutyPage } from './FridayDutyPage'
import { upcomingRosterDay } from './fridayRosterModel'

const capabilityState = vi.hoisted(() => ({
  allowed: new Set<string>(),
  isLoading: false,
  revision: 0,
  listeners: new Set<() => void>(),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => {
    React.useSyncExternalStore((listener) => {
      capabilityState.listeners.add(listener)
      return () => capabilityState.listeners.delete(listener)
    }, () => capabilityState.revision)
    return {
      capabilities: capabilityState.allowed,
      isLoading: capabilityState.isLoading,
      has: (capability: string) => capabilityState.allowed.has(capability),
    }
  },
}))
vi.mock('@/lib/pwaFileTransfer', () => ({ saveOrShareBlob: vi.fn() }))
vi.mock('@/pages/application/DocPdfCanvas', () => ({ default: () => <div role="img" aria-label="Test paper canvas" /> }))

const day = '2026-12-18'
const next = '2026-12-25'
const ids = { working: 'G9901', cover: 'G9902', conflict: 'G9903', annual: 'G9904', rest: 'G9905' }
const t = (key: string, args?: Record<string, unknown>) => i18n.t(`fridayDuty.${key}`, args)
// By content: a Blob that fetch returns is not an instance of jsdom's Blob class.
const xlsxFile = expect.objectContaining({
  type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  size: 22,
})

function person(employee_id: string, name_en: string, extra: Partial<FridayPerson> = {}): FridayPerson {
  return {
    employee_id, name_en, name_ar: 'موظف تجريبي', position_en: 'Fixture clerk', position_ar: 'كاتب تجريبي',
    department: 'Fixture branch', duty_unit: 'Fixture unit', duty_post: 'Fixture office', group: 'B', group_branch: null,
    branch: 'Fixture branch', post: 'Fixture office', status: 'work', cover: false, on_record: false, recent_count: 2,
    changes: [], edit: { employee_id, working: null, branch: null, post: null }, ...extra,
  }
}

function proposal(extra: Partial<FridayWeek> = {}): FridayWeek {
  return {
    day, group: 'B', state: 'proposal', revision: 1, editable: true, holiday: false, recording: false, in_register: false, token: 'source-token',
    saved_at: null, saved_by: null, removed_ids: ['G9998'],
    rows: [
      person(ids.working, 'Fixture North', { name_ar: 'موظف شمال', changes: ['location'] }),
      person(ids.cover, 'Fixture South', { name_ar: 'موظف جنوب', group: 'A', status: 'off' }),
      person(ids.conflict, 'Fixture East', { group: 'A', status: 'off', changes: ['assignment'] }),
      person(ids.annual, 'Fixture Annual', { status: 'annual' }),
      person(ids.rest, 'Fixture Rest', { group: 'A', status: 'rest' }),
    ],
    ...extra,
  }
}

const fetchStub = vi.fn<typeof fetch>()

function testPage(handler: (url: URL, request: RequestInit) => Response, entry = `/friday-duty?day=${day}`) {
  fetchStub.mockImplementation(async (input, request = {}) => handler(new URL(String(input), 'http://fixture.test'), request))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const router = createMemoryRouter([{ path: '/friday-duty', element: <FridayDutyPage /> }], { initialEntries: [entry] })
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  return { user: userEvent.setup(), router, client }
}

function pdfResponse() {
  return new Response('fixture file bytes', { headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename=fixture.pdf' } })
}

function xlsxResponse() {
  return new Response('fixture workbook bytes', { headers: {
    'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'content-disposition': 'attachment; filename=fixture.xlsx',
  } })
}

const chooseFriday = () => screen.getByRole('button', { name: /choose another Friday/ })

async function choose(user: UserEvent, field: HTMLElement, option: string) {
  await user.click(field)
  await user.click(await screen.findByRole('option', { name: option }))
}

/** Someone from the other group is added with a reason, not straight from the list. */
async function putOnDuty(user: UserEvent, name: string, reason: 'cover' | 'penalty' = 'cover') {
  await user.click(screen.getByRole('button', { name: t('putOnPerson', { name }) }))
  const details = within(screen.getByRole('dialog'))
  await choose(user, details.getByLabelText(t('reasonLabel')), t(`duty.${reason}`))
  await user.click(details.getByRole('button', { name: t('apply') }))
}

function noUnexpectedRequest(url: URL, request: RequestInit): never {
  throw new Error(`Unexpected ${request.method} ${url.pathname}${url.search}`)
}

beforeEach(() => {
  vi.clearAllMocks()
  capabilityState.allowed = new Set([FRIDAY_DUTY_MANAGE_CAP])
  capabilityState.isLoading = false
  capabilityState.revision = 0
  vi.stubGlobal('fetch', fetchStub)
})

function setCapabilities(allowed: readonly string[], isLoading = false) {
  capabilityState.allowed = new Set(allowed)
  capabilityState.isLoading = isLoading
  capabilityState.revision++
  act(() => {
    for (const listener of capabilityState.listeners) listener()
  })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Friday Duty', () => {
  it('pastes employee numbers, bulk-assigns searched staff and saves the full group list with branch choices', async () => {
    const base = proposal({ rows: proposal().rows.map((row) => ({ ...row, group: null, status: 'unassigned' })) })
    const writes: FridayGroupsWrite[] = []
    const { user } = testPage((url, request) => {
      if (url.pathname.endsWith('/week')) return Response.json(base)
      if (url.pathname.endsWith('/groups') && request.method === 'PUT') {
        writes.push(JSON.parse(String(request.body)))
        return Response.json({ ...base, token: 'groups-written' })
      }
      return noUnexpectedRequest(url, request)
    })
    await user.click(await screen.findByRole('button', { name: t('groupsTitle') }))
    const modal = screen.getByRole('dialog')
    await user.click(within(modal).getByLabelText(t('pasteIds')))
    await user.paste('g ٩٩٠٢، G-9902; G9999')
    await user.click(within(modal).getByRole('button', { name: t('assignPasted') }))
    expect(within(modal).getByText('G9999')).toBeVisible()
    await choose(user, within(modal).getByLabelText(t('assignTo')), t('group', { group: 'B' }))
    await user.type(within(modal).getByRole('searchbox'), 'Fixture North')
    await user.click(within(modal).getByRole('button', { name: t('selectVisible') }))
    await user.click(within(modal).getByRole('button', { name: t('assignSelected', { total: '1' }) }))
    await user.type(within(modal).getByLabelText(t('branchFor', { name: 'Fixture North' })), 'Alternate branch')
    await user.click(within(modal).getByRole('button', { name: t('saveGroups') }))
    await screen.findByText(t('groupsSaved'))
    expect(writes).toEqual([{ token: base.token, members: [
      { employee_id: ids.working, group: 'B', branch: 'Alternate branch' },
      { employee_id: ids.cover, group: 'A', branch: null },
      ...base.rows.slice(2).map((row) => ({ employee_id: row.employee_id, group: null, branch: null })),
    ] }])
  })

  it('assigns just the clicked employee and reopens their saved rotation without changing a namesake', async () => {
    const other = person(ids.cover, 'Same name', { group: 'A', group_branch: 'West', status: 'off' })
    const employee = person(ids.working, 'Same name', { group: null, status: 'unassigned' })
    const writes: FridayGroupsWrite[] = []
    const { user } = testPage((url, request) => {
      if (url.pathname.endsWith('/week')) return Response.json(proposal({ rows: [other, employee] }))
      if (url.pathname.endsWith('/groups') && request.method === 'PUT') {
        writes.push(JSON.parse(String(request.body)))
        return Response.json(proposal({ token: 'assigned', rows: [other, {
          ...employee, group: 'B', group_branch: 'East', branch: 'East', status: 'work',
        }] }))
      }
      return noUnexpectedRequest(url, request)
    })
    await user.click(await screen.findByText(t('status.unassigned')))
    const editor = within(screen.getByRole('dialog'))
    expect(editor.getByText(ids.working)).toBeVisible()
    expect(editor.queryByText(ids.cover)).not.toBeInTheDocument()
    await choose(user, editor.getByRole('combobox'), t('group', { group: 'B' }))
    await user.type(editor.getByRole('textbox'), 'East')
    await user.click(editor.getByRole('button', { name: i18n.t('common.save') }))
    await screen.findByText(t('assignmentSaved'))
    expect(writes).toEqual([{ token: 'source-token', members: [
      { employee_id: ids.cover, group: 'A', branch: 'West' },
      { employee_id: ids.working, group: 'B', branch: 'East' },
    ] }])
    await user.click(screen.getByText(ids.working))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: t('changeGroup') }))
    const reopened = within(screen.getByRole('dialog'))
    expect(reopened.getByRole('combobox')).toHaveTextContent(t('group', { group: 'B' }))
    expect(reopened.getByRole('textbox')).toHaveValue('East')
    await choose(user, reopened.getByRole('combobox'), t('group', { group: 'A' }))
    await user.keyboard('{Escape}')
    await user.click(reopened.getByRole('button', { name: t('discard') }))
    expect(writes).toHaveLength(1)
    expect(screen.getByRole('button', { name: /G9901/ })).toHaveTextContent(t('group', { group: 'B' }))
  })

  it('keeps leave, rest and conflict out of the cover pool and previews the edited order before saving', async () => {
    const base = proposal()
    const submitted: { path: string; body: FridayWrite }[] = []
    const { user } = testPage((url, request) => {
      if (url.pathname.endsWith('/week') && request.method === 'GET') return Response.json(base)
      if (url.pathname.endsWith('/preview') && request.method === 'POST') {
        submitted.push({ path: url.pathname, body: JSON.parse(String(request.body)) })
        return pdfResponse()
      }
      if (url.pathname.endsWith('/week') && request.method === 'PUT') {
        submitted.push({ path: url.pathname, body: JSON.parse(String(request.body)) })
        return Response.json({ ...base, state: 'draft', token: 'draft-token' })
      }
      return noUnexpectedRequest(url, request)
    })
    await screen.findByText('Fixture North')
    expect(screen.queryByText('Fixture South')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: t('filters.off') }))
    expect(screen.getByText('Fixture South')).toBeVisible()
    expect(screen.queryByText('Fixture East')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: t('filters.exceptions') }))
    expect(screen.getByText(t('status.conflict'))).toBeVisible()
    expect(screen.getByText(t('status.rest'))).toBeVisible()
    expect(screen.getByText(t('status.annual'))).toBeVisible()
    expect(screen.queryByRole('button', { name: /^put .* on duty/i })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: t('filters.all') }))
    await putOnDuty(user, 'Fixture South')
    await user.click(screen.getByText('Fixture South'))
    const modal = screen.getByRole('dialog')
    expect(within(modal).getByLabelText(t('reasonLabel'))).toHaveTextContent(t('duty.cover'))
    await user.type(within(modal).getByLabelText(t('weekPost'), { exact: false }), 'Coverage desk')
    await user.type(within(modal).getByLabelText(t('weekBranch'), { exact: false }), 'Coverage branch')
    await user.click(within(modal).getByRole('button', { name: t('apply') }))
    await user.click(screen.getByRole('button', { name: t('reorder') }))
    await user.click(screen.getByRole('button', { name: t('moveUp', { name: 'Fixture Rest' }) }))
    await user.click(screen.getByRole('button', { name: t('preview') }))
    const paper = await screen.findByRole('dialog')
    expect(await within(paper).findByRole('img', { name: 'Test paper canvas' })).toBeVisible()
    expect(submitted).toHaveLength(1)
    const rows = submitted[0].body.rows
    expect(rows.map((row) => row.employee_id)).toEqual([ids.working, ids.cover, ids.conflict, ids.rest, ids.annual])
    expect(rows[1]).toEqual({ employee_id: ids.cover, working: true, reason: 'cover', post: 'Coverage desk', branch: 'Coverage branch' })
    await user.click(within(paper).getByRole('button', { name: i18n.t('common.close') }))
    await user.click(screen.getByRole('button', { name: t('saveDraft') }))
    await screen.findByText(t('draftSaved'))
    expect(submitted[1]).toEqual({ path: '/api/v1/friday-duty/week', body: { token: base.token, finalize: false, rows } })
  })

  it('sorts everyone by job title, on leave or not', async () => {
    const [person] = proposal().rows
    const staff = ([['G9921', 'Second', 11], ['G9922', 'First', 11], ['G9923', 'Second', null], ['G9924', 'First', 4],
      ['G9925', 'Second', 5], ['G9926', 'First', 11],
      ['G9927', 'Second', 9, 'annual'], ['G9928', 'First', 2, 'annual']] as const).map(([employee_id, branch, rank, status]) =>
      ({ ...person, employee_id, branch, rank, status: status ?? 'work' as const, position_ar: rank ? `Rank ${rank}` : 'Unlisted', edit: { ...person.edit, employee_id } }))
    const submitted: FridayWrite[] = []
    const { user } = testPage((url, request) => {
      if (!url.pathname.endsWith('/week')) return noUnexpectedRequest(url, request)
      if (request.method === 'PUT') submitted.push(JSON.parse(String(request.body)))
      return Response.json(proposal({ rows: staff }))
    })
    await user.click(await screen.findByRole('button', { name: t('reorder') }))
    expect(screen.getByText(t('unlistedTitle'), { exact: false })).toBeVisible()
    expect(screen.getByText('Rank 4')).toBeVisible()
    await user.click(screen.getByRole('button', { name: t('sortByRank') }))
    await user.click(screen.getByRole('button', { name: t('saveDraft') }))
    await waitFor(() => expect(submitted).toHaveLength(1))
    // Equal titles keep their order, and nobody unlisted jumps ahead.
    expect(submitted[0].rows.map((row) => row.employee_id)).toEqual(['G9928', 'G9924', 'G9925', 'G9927', 'G9921', 'G9922', 'G9926', 'G9923'])
  })

  it('keeps following the roster after a sort that moves nobody', async () => {
    const [person] = proposal().rows
    const ranks = [1, 9]
    const { user, client } = testPage((url, request) => url.pathname.endsWith('/week')
      ? Response.json(proposal({ rows: ranks.map((rank, index) => ({ ...person, employee_id: `G993${index}`, rank,
        name_en: `Sample ${rank}`, edit: { ...person.edit, employee_id: `G993${index}` } })) }))
      : noUnexpectedRequest(url, request))
    await user.click(await screen.findByRole('button', { name: t('reorder') }))
    await user.click(screen.getByRole('button', { name: t('sortByRank') }))
    ranks.reverse()
    await act(() => client.invalidateQueries({ queryKey: ['friday-duty'] }))
    await waitFor(() => expect(screen.getAllByText(/^Sample/).map((item) => item.textContent)).toEqual(['Sample 9', 'Sample 1']))
    await user.click(screen.getByRole('button', { name: t('sortByRank') }))
    expect(screen.getAllByText(/^Sample/).map((item) => item.textContent)).toEqual(['Sample 1', 'Sample 9'])
  })

  it('guards Back and unload before weekly edits are applied, then allows explicit discard', async () => {
    const { user, router } = testPage((url, request) => {
      if (url.pathname.endsWith('/week')) return Response.json(proposal({ day: url.searchParams.get('day')! }))
      return noUnexpectedRequest(url, request)
    })
    await user.click(await screen.findByRole('button', { name: t('nextFriday') }))
    await waitFor(() => expect(screen.getByRole('time')).toHaveAttribute('datetime', next))
    await user.click(screen.getByText('Fixture North'))
    const post = screen.getByLabelText(t('weekPost'), { exact: false })
    await user.type(post, 'Coverage desk')
    await act(async () => { await router.navigate(-1) })
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: t('keepEditing') }))
    expect(router.state.location.search).toBe(`?day=${next}`)
    expect(post).toHaveValue('Coverage desk')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
    await act(async () => { await router.navigate(-1) })
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: t('discard') }))
    await waitFor(() => {
      expect(router.state.location.search).toBe(`?day=${day}`)
      expect(screen.getByRole('time')).toHaveAttribute('datetime', day)
      expect(post).not.toBeInTheDocument()
      expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
    })
  })

  it('guards unsaved navigation and labels a closed office Friday in the calendar and roster', async () => {
    const weeks: FridaySummary[] = [
      { day, group: 'B', state: 'proposal', revision: 1, holiday: false, recording: false, working: 1, annual: 1, saved_by: null, saved_at: null },
      { day: next, group: 'A', state: 'proposal', revision: 1, holiday: true, recording: false, working: 0, annual: 0, saved_by: null, saved_at: null },
    ]
    const { user, router } = testPage((url, request) => {
      if (url.pathname.endsWith('/week')) return Response.json(url.searchParams.get('day') === next
        ? proposal({ day: next, group: 'A', editable: false, holiday: true, rows: [], token: 'closed-week' }) : proposal())
      if (url.pathname.endsWith('/overview')) return Response.json({ today: '2026-12-17', upcoming: day, weeks, assignments: [] })
      return noUnexpectedRequest(url, request)
    })
    await user.click(await screen.findByRole('button', { name: t('filters.all') }))
    await putOnDuty(user, 'Fixture South')
    await user.click(screen.getByRole('button', { name: t('nextFriday') }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: t('keepEditing') }))
    expect(router.state.location.search).toBe(`?day=${day}`)
    expect(screen.getByText(t('unsaved'))).toBeVisible()
    await user.click(chooseFriday())
    const calendar = await screen.findByRole('dialog')
    await user.click(await within(calendar).findByRole('button', { name: /office holiday/i }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: t('discard') }))
    expect(await screen.findByText(t('holiday'))).toBeVisible()
    expect(screen.queryByRole('button', { name: t('saveDraft') })).not.toBeInTheDocument()
    expect(router.state.location.search).toBe(`?day=${next}`)
  })

  it('says a holiday cancelled an issued Friday instead of listing its duty', async () => {
    testPage((url, request) => url.pathname.endsWith('/week')
      ? Response.json(proposal({ state: 'final', editable: false, holiday: true })) : noUnexpectedRequest(url, request))
    expect(await screen.findByText(t('holidayIssued'))).toBeVisible()
    expect(screen.queryByText(t('state.final'))).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: t('revise') })).not.toBeInTheDocument()
  })

  it('drops an open revision when a holiday cancels the Friday', async () => {
    let holiday = false
    const { user, client } = testPage((url, request) => {
      if (!url.pathname.endsWith('/week')) return noUnexpectedRequest(url, request)
      return Response.json(url.searchParams.has('revise') ? proposal({ revision: 2 })
        : proposal({ state: 'final', editable: !holiday, holiday }))
    })
    await user.click(await screen.findByRole('button', { name: t('revise') }))
    expect(await screen.findByText(t('revisionReady'))).toBeVisible()
    holiday = true
    await act(() => client.invalidateQueries({ queryKey: ['friday-duty'] }))
    expect(await screen.findByText(t('holidayIssued'))).toBeVisible()
    expect(screen.queryByText(t('revisionReady'))).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: t('saveDraft') })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: t('downloadPdf') })).toBeEnabled()
  })

  it('revises against the proposal token and downloads the exact immutable version chosen from the version list', async () => {
    const issued = proposal({ state: 'final', token: 'issued-token' })
    const revision = proposal({ revision: 2, token: 'revise-token' })
    const archive: FridaySummary = { day, group: 'B', state: 'final', revision: 1, holiday: false, recording: false, working: 1, annual: 1, saved_by: null, saved_at: null }
    const writePayloads: FridayWrite[] = []
    const exports: string[] = []
    const { user } = testPage((url, request) => {
      if (url.pathname.endsWith('/history')) return Response.json([archive])
      if (url.pathname.endsWith('/export/xlsx')) {
        exports.push(`${url.pathname}${url.search}`)
        return new Response('fixture workbook bytes', { headers: {
          'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'content-disposition': 'attachment; filename=fixture.xlsx',
        } })
      }
      if (url.pathname.endsWith('/week')) {
        if (request.method === 'PUT') {
          writePayloads.push(JSON.parse(String(request.body)))
          return Response.json({ ...revision, state: 'final', token: 'new-issued-token' })
        }
        if (url.searchParams.get('revision') === '1') return Response.json({ ...issued, editable: false })
        if (url.searchParams.get('revise') === 'true') return Response.json(revision)
        return Response.json(issued)
      }
      return noUnexpectedRequest(url, request)
    })
    await user.click(await screen.findByRole('button', { name: t('revise') }))
    await user.click(await screen.findByRole('button', { name: t('finalize') }))
    expect(writePayloads).toHaveLength(0)
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: t('finalize') }))
    await screen.findByText(t('finalized'))
    expect(writePayloads).toMatchObject([{ token: revision.token, finalize: true }])
    await user.click(screen.getByRole('button', { name: /revision 2/i }))
    await user.click(await screen.findByRole('menuitem', { name: /revision 1/i }))
    await user.click(await screen.findByRole('button', { name: t('downloadExcel') }))
    await waitFor(() => expect(saveOrShareBlob).toHaveBeenCalledWith(xlsxFile, 'fixture.xlsx'))
    expect(exports).toEqual([`/api/v1/friday-duty/export/xlsx?day=${day}&revision=1`])
    expect(screen.queryByRole('button', { name: t('revise') })).not.toBeInTheDocument()
  })

  it('keeps unsaved changes after a stale write and requires a reload before another write', async () => {
    let attempted = false
    const { user } = testPage((url, request) => {
      if (url.pathname.endsWith('/week') && request.method === 'GET') {
        return Response.json(proposal(attempted ? { token: 'fresh-token' } : {}))
      }
      if (url.pathname.endsWith('/week') && request.method === 'PUT') {
        attempted = true
        return Response.json({ error: { code: 'FRIDAY_STALE', message: 'stale test token' } }, { status: 409 })
      }
      return noUnexpectedRequest(url, request)
    })
    await user.click(await screen.findByRole('button', { name: t('filters.all') }))
    await putOnDuty(user, 'Fixture South')
    await user.click(screen.getByRole('button', { name: t('saveDraft') }))
    expect(await screen.findByText(t('errors.stale'))).toBeVisible()
    expect(screen.getByRole('button', { name: t('filters.work') })).toHaveAccessibleDescription('2')
    expect(screen.queryByRole('button', { name: t('saveDraft') })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: t('reload') }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: t('discard') }))
    expect(await screen.findByRole('button', { name: t('putOnPerson', { name: 'Fixture South' }) })).toBeVisible()
    expect(screen.getByRole('button', { name: t('filters.work') })).toHaveAccessibleDescription('1')
  })

  it('keeps a revision open across a group save and a background fetch of the issued week', async () => {
    const issued = proposal({ state: 'final', token: 'issued' })
    const { user, client } = testPage((url, request) => {
      if (url.pathname.endsWith('/week')) return Response.json(url.searchParams.has('revise')
        ? proposal({ revision: 2, token: 'revision' }) : issued)
      if (url.pathname.endsWith('/groups')) return Response.json(proposal({ revision: 2, token: 'new-groups' }))
      return noUnexpectedRequest(url, request)
    })
    await user.click(await screen.findByRole('button', { name: t('revise') }))
    await user.click(await screen.findByRole('button', { name: t('groupsTitle') }))
    const modal = screen.getByRole('dialog')
    await user.type(within(modal).getByLabelText(t('branchFor', { name: 'Fixture North' })), 'West')
    await user.click(within(modal).getByRole('button', { name: t('saveGroups') }))
    await screen.findByText(t('groupsSaved'))
    await user.click(screen.getByRole('button', { name: t('filters.all') }))
    await putOnDuty(user, 'Fixture South')
    await client.refetchQueries({ queryKey: ['friday-duty', 'week'] })
    await user.click(screen.getByRole('button', { name: t('filters.work') }))
    expect(screen.getByText('Fixture South')).toBeVisible()
    expect(screen.getByRole('button', { name: t('saveDraft') })).toBeEnabled()
  })

  it('keeps a penalty a penalty when the roster is copied', async () => {
    const penalty = { employee_id: ids.cover, working: true, reason: 'penalty' as const }
    const issued = proposal({ state: 'final', rows: [person(ids.cover, 'Fixture South', { group: 'A', edit: penalty })] })
    const destination = proposal({ day: '2027-01-08', rows: [person(ids.cover, 'Fixture South', { group: 'A', status: 'off' })] })
    const writes: FridayWrite[] = []
    const { user } = testPage((url, request) => {
      if (url.pathname.endsWith('/week') && request.method === 'PUT') {
        writes.push(JSON.parse(String(request.body)))
        return Response.json({ ...destination, state: 'draft' })
      }
      if (url.pathname.endsWith('/week')) return Response.json(url.searchParams.get('day') === destination.day ? destination : issued)
      return noUnexpectedRequest(url, request)
    })
    await user.click(await screen.findByRole('button', { name: t('duplicate') }))
    const copy = within(screen.getByRole('dialog'))
    fireEvent.change(copy.getByLabelText(t('destinationFriday')), { target: { value: destination.day } })
    await user.click(copy.getByRole('checkbox', { name: t('copyOverrides') }))
    await user.click(copy.getByRole('button', { name: t('reviewCopy') }))
    await user.click(await screen.findByRole('button', { name: t('saveDraft') }))
    await waitFor(() => expect(writes[0]?.rows[0]).toMatchObject(penalty))
  })

  it('duplicates into editable rows without writing first or carrying cover onto protected staff', async () => {
    const issued = proposal({ state: 'final', rows: [
      person(ids.cover, 'Fixture South', { group: 'A', cover: true, edit: { employee_id: ids.cover, working: true } }),
      ...proposal().rows.filter((row) => row.employee_id !== ids.cover),
    ] })
    const destination = proposal({ day: next, group: 'A', token: 'destination-token', rows: [
      person(ids.working, 'Fixture North', { group: 'A' }),
      person(ids.cover, 'Fixture South', { group: 'B', status: 'rest' }),
    ] })
    const { user } = testPage((url, request) => {
      if (url.pathname.endsWith('/week') && request.method === 'GET') return Response.json(url.searchParams.get('day') === next ? destination : issued)
      return noUnexpectedRequest(url, request)
    })
    await user.click(await screen.findByRole('button', { name: t('duplicate') }))
    const copy = screen.getByRole('dialog')
    fireEvent.change(within(copy).getByLabelText(t('destinationFriday')), { target: { value: next } })
    await user.click(within(copy).getByRole('checkbox', { name: t('copyOverrides') }))
    await user.click(within(copy).getByRole('button', { name: t('reviewCopy') }))
    expect(await screen.findByText(t('copyReady'))).toBeVisible()
    await user.click(screen.getByRole('button', { name: t('filters.all') }))
    expect(screen.getByText(t('status.rest'))).toBeVisible()
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('Fixture South')
    expect(fetchStub.mock.calls.every(([, request]) => request?.method === 'GET')).toBe(true)
  })

  it('renders Arabic names and controls without changing G-number direction', async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage('ar')
    document.documentElement.dir = 'rtl'
    try {
      const { user } = testPage(() => Response.json(proposal()))
      await user.type(await screen.findByRole('searchbox', { name: t('searchPeople') }), '٩٩٠١')
      expect(screen.getByText('موظف شمال')).toBeVisible()
      expect(screen.getByText(ids.working)).toHaveAttribute('dir', 'ltr')
      expect(screen.queryByText('موظف جنوب')).not.toBeInTheDocument()
    } finally {
      cleanup()
      document.documentElement.dir = ''
      await i18n.changeLanguage('en')
      i18n.removeResourceBundle('ar', 'translation')
    }
  })

  it('counts everyone who scanned as present and gives the reason only in the details', async () => {
    const scan = { state: 'present' as const, first_in: '06:58', final_out: '11:35', late_minutes: 0, early_exit_minutes: 0 }
    const { user } = testPage((url, request) => {
      if (url.pathname.endsWith('/week')) return Response.json(proposal({ recording: true, state: 'final', editable: false, rows: [
        person(ids.working, 'Fixture North', { attendance: scan }),
        person(ids.cover, 'Fixture South', { group: 'A', on_record: true, attendance: scan, edit: { employee_id: ids.cover, working: true, reason: 'penalty' } }),
        person(ids.annual, 'Fixture Absent', { attendance: { state: 'missing', late_minutes: 0, early_exit_minutes: 0 } }),
      ] }))
      return noUnexpectedRequest(url, request)
    })
    expect(await screen.findByText(t('countSeen', { total: '2', of: '3' }))).toBeVisible()
    expect(screen.getAllByText(i18n.t('attendance.state.verified'))).toHaveLength(2)
    expect(screen.getByText(i18n.t('attendance.state.absent'))).toBeVisible()
    expect(screen.queryByText(t('duty.penalty'))).not.toBeInTheDocument()
    await user.click(screen.getByText('Fixture South'))
    expect(within(screen.getByRole('dialog')).getByText(t('duty.penalty'))).toBeVisible()
  })

  it('waits for capabilities before requesting a roster', () => {
    setCapabilities([FRIDAY_DUTY_VIEW_CAP], true)
    testPage(() => noUnexpectedRequest(new URL('http://fixture.test'), {}))
    expect(screen.getByText(i18n.t('common.loading'))).toBeVisible()
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it('shows an issued roster read-only to a view-only user and hides all write and preview actions', async () => {
    setCapabilities([FRIDAY_DUTY_VIEW_CAP])
    const issued = proposal({ state: 'final', editable: false, token: 'issued-token' })
    testPage((url, request) => {
      if (url.pathname.endsWith('/week') && request.method === 'GET') return Response.json(issued)
      return noUnexpectedRequest(url, request)
    })
    expect(await screen.findByText('Fixture North')).toBeVisible()
    expect(screen.getByRole('time')).toHaveAttribute('datetime', day)
    expect(screen.getByText(t('state.final'))).toBeVisible()
    for (const label of ['saveDraft', 'revise', 'duplicate', 'preview', 'finalize', 'groupsTitle', 'reorder', 'guide.label']) {
      expect(screen.queryByRole('button', { name: t(label) })).not.toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: /^(put|take) .* duty/i })).not.toBeInTheDocument()
    expect(chooseFriday()).toBeVisible()
    expect(screen.getByRole('button', { name: t('downloadExcel') })).toBeVisible()
    expect(screen.getByRole('button', { name: t('downloadPdf') })).toBeVisible()
  })

  it('lets a view-only user move between Fridays, navigate issued revisions, and export the selected issue', async () => {
    setCapabilities([FRIDAY_DUTY_VIEW_CAP])
    const revisionOne = proposal({ state: 'final', editable: false, revision: 1, token: 'revision-1' })
    const revisionTwo = proposal({ state: 'final', editable: false, revision: 2, token: 'revision-2' })
    const issuedNext = proposal({ day: next, group: 'A', state: 'final', editable: false, token: 'next-issued' })
    const history: FridaySummary[] = [
      { day, group: 'B', state: 'final', revision: 2, holiday: false, recording: false, working: 1, annual: 1, saved_by: null, saved_at: null },
      { day, group: 'B', state: 'final', revision: 1, holiday: false, recording: false, working: 1, annual: 1, saved_by: null, saved_at: null },
      { day: next, group: 'A', state: 'draft', revision: 1, holiday: false, recording: false, working: 1, annual: 0, saved_by: null, saved_at: null },
    ]
    const exports: string[] = []
    const { user, router } = testPage((url, request) => {
      if (url.pathname.endsWith('/week')) {
        if (url.searchParams.get('day') === next) return Response.json(issuedNext)
        return Response.json(url.searchParams.get('revision') === '1' ? revisionOne : revisionTwo)
      }
      if (url.pathname.endsWith('/history')) return Response.json(history)
      if (url.pathname.endsWith('/export/xlsx')) {
        exports.push(`${url.pathname}${url.search}`)
        return xlsxResponse()
      }
      return noUnexpectedRequest(url, request)
    })
    expect(await screen.findByText('Fixture North')).toBeVisible()
    await user.click(screen.getByRole('button', { name: t('nextFriday') }))
    await waitFor(() => expect(screen.getByRole('time')).toHaveAttribute('datetime', next))
    await user.click(screen.getByRole('button', { name: t('previousFriday') }))
    await waitFor(() => expect(screen.getByRole('time')).toHaveAttribute('datetime', day))

    await user.click(screen.getByRole('button', { name: /revision 2/i }))
    await user.click(await screen.findByRole('menuitem', { name: /revision 1/i }))
    await waitFor(() => expect(router.state.location.search).toBe(`?day=${day}&revision=1`))
    expect(await screen.findByText(t('revision', { revision: '1' }))).toBeVisible()
    await user.click(screen.getByRole('button', { name: t('downloadExcel') }))
    await waitFor(() => expect(saveOrShareBlob).toHaveBeenCalledWith(xlsxFile, 'fixture.xlsx'))
    expect(exports).toEqual([`/api/v1/friday-duty/export/xlsx?day=${day}&revision=1`])

    await user.click(screen.getByRole('button', { name: t('openCurrent') }))
    await waitFor(() => expect(router.state.location.search).toBe(`?day=${day}`))
    expect(await screen.findByText(t('revision', { revision: '2' }))).toBeVisible()
  })

  it.each([
    ['2026-12-17T19:59:00Z', day],
    ['2026-12-18T19:59:00Z', day],
    ['2026-12-18T20:00:00Z', next],
  ])('opens the next local Friday for an empty viewer calendar at %s', (now, expected) => {
    expect(upcomingRosterDay(new Date(now))).toBe(expected)
  })

  it('shows a graceful no-issued state for view-only users while keeping date navigation', async () => {
    setCapabilities([FRIDAY_DUTY_VIEW_CAP])
    const issuedNext = proposal({ day: next, group: 'A', state: 'final', editable: false, token: 'next-issued' })
    const { user, router } = testPage((url, request) => {
      if (url.pathname.endsWith('/week')) {
        if (url.searchParams.get('day') === next) return Response.json(issuedNext)
        return Response.json({ error: { code: 'FRIDAY_NOT_ISSUED', message: 'No issued roster for this Friday.' } }, { status: 404 })
      }
      if (url.pathname.endsWith('/overview')) return Response.json({
        today: day, upcoming: day, weeks: [
          { day, group: 'B', state: 'draft', revision: 1, holiday: false, recording: false, working: 1, annual: 0, saved_by: null, saved_at: null },
        ], assignments: [],
      })
      return noUnexpectedRequest(url, request)
    })
    expect(await screen.findByText(t('noIssued'))).toBeVisible()
    expect(screen.getByText(t('noIssuedHelp'))).toBeVisible()
    expect(screen.queryByRole('button', { name: t('saveDraft') })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: t('reload') })).not.toBeInTheDocument()

    await user.click(chooseFriday())
    const calendar = await screen.findByRole('dialog')
    expect(await within(calendar).findByText(t('noIssuedWeeks'))).toBeVisible()
    await user.click(within(calendar).getByRole('button', { name: i18n.t('common.close') }))

    await user.click(screen.getByRole('button', { name: t('nextFriday') }))
    await waitFor(() => expect(screen.getByRole('time')).toHaveAttribute('datetime', next))
    expect(await screen.findByText('Fixture North')).toBeVisible()
    expect(router.state.location.search).toBe(`?day=${next}`)
  })

  it('drops a cached manager draft and its write actions when permission changes to view-only', async () => {
    const draft = proposal()
    let weekCalls = 0
    testPage((url, request) => {
      if (url.pathname.endsWith('/week') && request.method === 'GET') {
        weekCalls++
        if (capabilityState.allowed.has(FRIDAY_DUTY_MANAGE_CAP)) return Response.json(draft)
        return Response.json({ error: { code: 'FRIDAY_NOT_ISSUED', message: 'No issued roster for this Friday.' } }, { status: 404 })
      }
      return noUnexpectedRequest(url, request)
    })
    expect(await screen.findByText('Fixture North')).toBeVisible()
    expect(screen.getByRole('button', { name: t('saveDraft') })).toBeVisible()

    setCapabilities([FRIDAY_DUTY_VIEW_CAP])
    expect(screen.queryByText('Fixture North')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: t('saveDraft') })).not.toBeInTheDocument()
    expect(await screen.findByText(t('noIssued'))).toBeVisible()
    expect(weekCalls).toBe(2)
  })
})
