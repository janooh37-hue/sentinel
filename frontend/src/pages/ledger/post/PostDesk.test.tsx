import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import '@/lib/i18n'
import { PostDesk } from './PostDesk'

vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ status: 'authed', user: { id: 1 } }) }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => false }) }))

function mount(draft: boolean, failure: number, inbox = ['HR']) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['ld-org', 1], { mine: ['HR'], inbox, people: [], departments: ['HR'], department_names: {}, department_labels: {} })
  client.setQueryData(['notifications', 'counts'], { book_post: 1 })
  const message = {
    id: 42, sender: { id: draft ? 1 : 2, name: 'Test' }, subject: 'Original', kind: 'new', revision: 1,
    parent_id: null, parent_ref: null, department: 'HR',
    body_html: '<p>Draft</p>', links: [], files: [], history: [], recipients: [], target_recipients: [],
    departments: [], level: 'general', priority: 'normal', updated_at: '2026-12-17T10:00:00Z',
    permissions: {}, reply: {}, tracking: [], ref: draft ? null : 'P-42', state: draft ? 'draft' : 'released',
  }
  const requests: string[] = []
  let failing = true
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = String(input).split('?')[0]
    if (path.endsWith('/42/open') || path.endsWith('/book-post/42')) {
      requests.push(init?.method ?? 'GET')
      if (failing && (!draft || requests.length > 1)) return Response.json({ detail: 'Unavailable' }, { status: failure })
      return Response.json(message)
    }
    if (path.endsWith('/book-post')) return Response.json({ items: [], total: 0, unread: 1 })
    if (path.endsWith('/tasks/42')) return Response.json({ departments: [], personal_archive_action: null })
    return Response.json([])
  })
  const router = createMemoryRouter([{ path: '/ledger', element: <PostDesk direct={false} settings={null} /> }], {
    initialEntries: [`/ledger?tab=books&box=${draft ? 'drafts' : 'inbox'}&post=42`],
  })
  const { container } = render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  return { client, requests, container, recover: () => { failing = false } }
}

afterEach(() => { vi.restoreAllMocks() })

it.each([503, 401, 403, 404])('preserves draft text and queued files on transient refresh errors only (%i)', async status => {
  const { client, container, recover } = mount(true, status)
  const subject = await screen.findByDisplayValue('Original', {}, { timeout: 3000 })
  fireEvent.change(subject, { target: { value: 'Still editing' } })
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [new File(['text'], 'pending.pdf')] } })
  expect(screen.getByText('pending.pdf')).toBeInTheDocument()
  await act(async () => { await client.refetchQueries({ queryKey: ['book-post', 'message'] }) })
  await screen.findByRole('alert')
  if (status !== 503) {
    expect(screen.queryByDisplayValue('Still editing')).not.toBeInTheDocument()
    expect(screen.queryByText('pending.pdf')).not.toBeInTheDocument()
    expect(client.getQueryData(['book-post', 'message', 1, '42'])).toBeUndefined()
    return
  }
  expect(screen.getByDisplayValue('Still editing')).toBeVisible()
  expect(screen.getByText('pending.pdf')).toBeVisible()
  recover()
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  expect(screen.getByDisplayValue('Still editing')).toBeVisible()
  expect(screen.getByText('pending.pdf')).toBeVisible()
})

it('retries an intentional open before using passive detail refreshes', async () => {
  const { client, requests, recover } = mount(false, 503)
  const retry = await screen.findByRole('button', { name: 'Try again' })
  expect(client.getQueryState(['notifications', 'counts'])?.isInvalidated).toBe(false)
  recover()
  fireEvent.click(retry)
  await screen.findByText('P-42', {}, { timeout: 3000 })
  expect(client.getQueryState(['notifications', 'counts'])?.isInvalidated).toBe(true)
  await act(async () => { await client.refetchQueries({ queryKey: ['book-post', 'message'] }) })
  expect(requests).toEqual(['POST', 'POST', 'GET'])
})

it.each([true, false])('shows shared department places only to those who share its inbox (%s)', async shares => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['ld-org', 1], { mine: ['HR'], inbox: shares ? ['HR'] : [], people: [], departments: ['HR'], department_names: {}, department_labels: {} })
  const lists: URLSearchParams[] = []
  let folders = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = new URL(String(input), 'http://test')
    if (url.pathname.endsWith('/book-post')) { lists.push(url.searchParams); return Response.json({ items: [], total: 0, unread: 0 }) }
    if (url.pathname.includes('/book-post/folders/post')) folders += 1
    return Response.json([])
  })
  // A saved link to the team box opens the person's own inbox instead.
  const router = createMemoryRouter([{ path: '/ledger', element: <PostDesk direct={false} settings={null} /> }], {
    initialEntries: ['/ledger?tab=books&box=team&department=HR'],
  })
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  await waitFor(() => expect(lists.length).toBeGreaterThan(0))
  expect(lists[0]!.get('workspace')).toBe(shares ? 'team' : 'department')
  expect(lists[0]!.get('department')).toBe(shares ? 'HR' : null)
  expect(screen.queryAllByRole('combobox', { name: 'Department' }).length > 0).toBe(shares)
  expect(folders > 0).toBe(shares)
  // Writing for the department stays open to every member.
  expect(screen.getAllByRole('button', { name: 'Compose' })[0]).toBeInTheDocument()
})

it.each([[['HR'], 1], [[], 0]])('offers filing only with department folders to file into (%j)', async (inbox, buttons) => {
  const { recover } = mount(false, 503, inbox as string[])
  const retry = await screen.findByRole('button', { name: 'Try again' })
  recover()
  fireEvent.click(retry)
  await screen.findByText('P-42', {}, { timeout: 3000 })
  expect(screen.queryAllByRole('button', { name: 'File in folders' })).toHaveLength(buttons as number)
})
