import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import '@/lib/i18n'
import { PostDesk } from './PostDesk'

vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ status: 'authed', user: { id: 1 } }) }))
const caps = vi.hoisted(() => new Set<string>())
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: (cap: string) => caps.has(cap) }) }))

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
  const router = createMemoryRouter([
    { path: '/ledger', element: <PostDesk direct={false} settings={null} /> },
    { path: '*', element: null },
  ], {
    initialEntries: [`/ledger?tab=books&box=${draft ? 'drafts' : 'inbox'}&post=42`],
  })
  const { container } = render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  return { client, requests, container, router, recover: () => { failing = false } }
}

afterEach(() => { vi.restoreAllMocks(); caps.clear() })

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

it.each([
  ['Create book', '/services/general_book'],
  ['Create report', '/services/report'],
])('%s leaves the draft for its service and carries the way back', async (name, path) => {
  for (const cap of ['books.ledger', 'documents.generate', 'books.create', 'books.edit', 'books.service.General Book', 'books.service.Report']) caps.add(cap)
  const { recover, router } = mount(true, 503)
  recover()
  fireEvent.click(await screen.findByRole('button', { name }, { timeout: 3000 }))
  await waitFor(() => expect(router.state.location.pathname).toBe(path))
  expect(router.state.location.state).toEqual({ booksLedgerReturn: { accountId: 1, draftId: 42, revision: 1 } })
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

it.each([
  { who: 'a member who shares the inbox', mine: ['HR'], inbox: ['HR'], admin: false, box: true, folders: true },
  { who: 'a member without the shared inbox', mine: ['HR'], inbox: [], admin: false, box: false, folders: false },
  { who: 'a person without a department', mine: [], inbox: [], admin: false, box: false, folders: false },
  { who: 'a routing administrator without a department', mine: [], inbox: [], admin: true, box: true, folders: true },
])('shows shared places and follows their saved links for $who', async ({ mine, inbox, admin, box, folders }) => {
  if (admin) caps.add('books.routing_admin')
  const lists: URLSearchParams[] = []
  let folderRequests = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = new URL(String(input), 'http://test')
    if (url.pathname.endsWith('/book-post')) { lists.push(url.searchParams); return Response.json({ items: [], total: 0, unread: 0 }) }
    if (url.pathname.includes('/book-post/folders/post')) folderRequests += 1
    return Response.json([])
  })
  const open = (search: string) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(['ld-org', 1], { mine, inbox, people: [], departments: ['HR'], department_names: {}, department_labels: {} })
    const router = createMemoryRouter([{ path: '/ledger', element: <PostDesk direct={false} settings={null} /> }], { initialEntries: [`/ledger?tab=books&${search}`] })
    return render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  }
  const team = open('box=team&department=HR')
  await waitFor(() => expect(lists).toHaveLength(1))
  expect(lists[0]!.get('workspace')).toBe(box ? 'team' : 'department')
  expect(lists[0]!.get('department')).toBe(inbox[0] ?? null)
  expect(screen.queryAllByRole('combobox', { name: 'Department', hidden: true }).length > 0).toBe(inbox.length > 0)
  expect(folderRequests > 0).toBe(folders)
  // Writing for the department stays open to every member.
  expect(screen.queryAllByRole('button', { name: 'New message' }).length > 0).toBe(mine.length > 0)
  team.unmount()

  // Without the folder's own place, its link opens the person's inbox.
  open('filing=3')
  await waitFor(() => expect(lists).toHaveLength(2))
  expect(lists[1]!.get('folder_id')).toBe(folders ? '3' : null)
  expect(lists[1]!.get('scope')).toBe(folders ? 'all' : 'inbox')
})

it.each([[['HR'], 1], [[], 0]])('offers filing only with department folders to file into (%j)', async (inbox, buttons) => {
  const { recover } = mount(false, 503, inbox as string[])
  const retry = await screen.findByRole('button', { name: 'Try again' })
  recover()
  fireEvent.click(retry)
  await screen.findByText('P-42', {}, { timeout: 3000 })
  expect(screen.queryAllByRole('button', { name: 'File in folders' })).toHaveLength(buttons as number)
})
