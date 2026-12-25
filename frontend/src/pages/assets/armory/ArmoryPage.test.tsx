import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError, type ArmoryItemDetailRead, type ArmoryPaperRead } from '@/lib/api'
import i18n from '@/lib/i18n'
import * as files from '@/lib/pwaFileTransfer'
import { toast } from '@/lib/toast'

import { candidate, cuffs, handing, holder, rifle, rounds, safeOne, safeTwo } from './armoryFixtures'
import { orgToday } from './armoryFormat'
import { testGuard } from './licences/guardsFixtures'
import { ArmoryPage } from './ArmoryPage'

const access = vi.hoisted(() => ({ edit: true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => cap !== 'armory.edit' || access.edit, isLoading: false }),
}))
const screenSize = vi.hoisted(() => ({ mobile: false }))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => screenSize.mobile }))
vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ user: { id: 1, email: 'keeper@example.test', employee_id: 'T-0009' }, status: 'authed' }),
}))

function mount(...urls: string[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
  const router = createMemoryRouter([{ path: '*', element: <ArmoryPage /> }], { initialEntries: urls.length ? urls : ['/holdings/armory'] })
  render(
    <QueryClientProvider client={client}><I18nextProvider i18n={i18n}>
      <RouterProvider router={router} />
    </I18nextProvider></QueryClientProvider>,
  )
  return {
    /** What returning to the window does, until the answers are on screen. */
    refresh: () => act(async () => {
      await client.refetchQueries({ type: 'active' })
      await new Promise(resolve => setTimeout(resolve, 10))
    }),
    back: () => act(async () => { await router.navigate(-1) }),
    search: () => new URLSearchParams(router.state.location.search),
  }
}

const cuffsInStock = { ...cuffs, totals: { ...cuffs.totals, in_safe: 4, available_qty: 4 } }
const down = () => new ApiError(503, 'HTTP_503', 'Untranslated')

/** The page reads one paper and the list from the same record. */
function servePaper(paper: ArmoryPaperRead) {
  vi.mocked(api.getArmoryPaper).mockResolvedValue(paper)
  vi.mocked(api.listArmoryPapers).mockResolvedValue({ items: [paper], page: 1, page_size: 50, total: 1 })
}

beforeEach(async () => {
  access.edit = true
  screenSize.mobile = false
  await i18n.changeLanguage('en')
  vi.spyOn(api, 'listArmorySafes').mockResolvedValue([safeOne, safeTwo])
  vi.spyOn(api, 'listArmoryItems').mockResolvedValue([rifle, rounds, cuffs])
  vi.spyOn(api, 'getArmoryItem').mockImplementation(async id => [rifle, rounds, cuffs].find(item => item.id === id)!)
  vi.spyOn(api, 'listArmoryPeople').mockResolvedValue([candidate])
  vi.spyOn(api, 'getArmoryPaper')
  vi.spyOn(api, 'listArmoryPapers')
  servePaper(handing)
})
afterEach(() => { vi.restoreAllMocks() })

describe('Armory store', () => {
  it('shows stock per safe, hides items not in stock until asked, and searches by safe', async () => {
    const user = userEvent.setup()
    mount()
    expect(await screen.findByRole('link', { name: rifle.name })).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Cuffs' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: 'Show items not in stock' }))
    expect(screen.getByRole('link', { name: 'Cuffs' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: /Wathbah 2/ }))
    await waitFor(() => expect(api.listArmoryItems).toHaveBeenLastCalledWith({ safe_id: 2 }))
    expect(screen.getByRole('button', { name: /Wathbah 2/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('renames the open safe with the name the keeper uses', async () => {
    const user = userEvent.setup()
    const update = vi.spyOn(api, 'updateArmorySafe').mockResolvedValue({ ...safeOne, name: 'New name' })
    mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Edit safe' }))
    const name = screen.getByLabelText(/^Safe name/)
    expect(name).toHaveValue(safeOne.name)
    fireEvent.change(name, { target: { value: '  New name ' } })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(update).toHaveBeenCalledExactlyOnceWith(1, { name: 'New name', work_site: 'Wathbah 1', seen: { name: safeOne.name, work_site: 'Wathbah 1' } })
    expect(await screen.findByText('Safe saved.')).toBeVisible()
  })

  it('keeps the open item when its safe is renamed', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'updateArmorySafe').mockResolvedValue({ ...safeOne, name: 'New name' })
    const page = mount('/holdings/armory?safe=1&item=11')
    await user.click(await screen.findByRole('button', { name: 'Edit safe' }))
    fireEvent.change(screen.getByLabelText(/^Safe name/), { target: { value: 'New name' } })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Safe saved.')).toBeVisible()
    expect(page.search().get('item')).toBe('11')
  })

  const guardPage = { items: [testGuard], page: 1, page_size: 50, total: 1, filter_counts: { missing: 0, expired: 0, expiring: 1, valid: 0 } }

  it('shows licences when the safes do not load', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listArmorySafes).mockRejectedValue(down())
    vi.spyOn(api, 'listArmoryGuards').mockResolvedValue(guardPage)
    mount()
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toBeVisible()
    await user.click(screen.getByRole('link', { name: 'Licences' }))
    expect((await screen.findAllByText('Test Guard One'))[0]).toBeVisible()
  })

  it('keeps licences closed after a denied read until the safes load again', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'listArmoryGuards').mockResolvedValue(guardPage)
    const page = mount('/holdings/armory?tab=licences')
    expect((await screen.findAllByText('Test Guard One'))[0]).toBeVisible()
    vi.mocked(api.listArmorySafes).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Untranslated'))
    await page.refresh()
    expect(screen.queryByText('Test Guard One')).not.toBeInTheDocument()

    vi.mocked(api.listArmorySafes).mockReturnValue(new Promise(() => {}))
    const pages = within(screen.getByRole('navigation', { name: 'Armory pages' }))
    await user.click(pages.getByRole('link', { name: 'Store' }))
    await user.click(pages.getByRole('link', { name: 'Licences' }))
    expect(screen.queryByText('Test Guard One')).not.toBeInTheDocument()
  })

  it('offers a viewer no way to change stock', async () => {
    access.edit = false
    mount('/holdings/armory?safe=1&item=11')
    expect(await screen.findByText('SR-0101')).toBeVisible()
    for (const name of ['Hand out', 'Receive stock', 'Add item', 'Add safe', 'Edit safe', 'Edit item', /^Change state/]) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }
  })

  it('receives numbered and counted stock on one paper', async () => {
    const user = userEvent.setup()
    const receipt: ArmoryPaperRead = { ...handing, id: 41, record_ref: 'IN-0041', kind: 'receipt', state: 'closed', person: null, source: 'supplier', lines: [] }
    const create = vi.spyOn(api, 'createArmoryReceipt').mockResolvedValue(receipt)
    mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Receive stock' }))
    const dialog = screen.getByRole('dialog', { name: 'Receive stock' })
    const save = within(dialog).getByRole('button', { name: 'Receive stock' })
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Received from' }), 'Supplier')
    expect(await within(dialog).findByRole('button', { name: 'Rounds' })).toBeVisible()
    await user.type(within(dialog).getByRole('searchbox', { name: 'Item' }), 'بندقيه')
    expect(within(dialog).queryByRole('button', { name: 'Rounds' })).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: rifle.name }))
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Serials to record' }), { target: { value: 'sr-1 sr-1' } })
    expect(save).toBeDisabled()
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Serials to record' }), { target: { value: 'sr-1\nsr-٢' } })
    await user.click(within(dialog).getByRole('button', { name: 'Add another item' }))
    expect(within(dialog).queryByRole('button', { name: rifle.name })).toBeNull()
    await user.type(within(dialog).getByRole('searchbox', { name: 'Item' }), 'roun{Enter}')
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Quantity' }), { target: { value: '٦٠' } })
    servePaper(receipt)
    await user.click(save)

    expect(create).toHaveBeenCalledExactlyOnceWith({
      request_id: expect.any(String), safe_id: 1, received_on: orgToday(), source: 'supplier', reference: null, note: null,
      lines: [
        { item_id: 11, entry: { type: 'serial', serial_codes: ['SR-1', 'SR-2'] } },
        { item_id: 12, entry: { type: 'quantity', qty: 60 } },
      ],
    })
    expect(await screen.findByRole('button', { name: 'Print receiving paper' })).toBeVisible()
  })
})

describe('Forms while the page changes', () => {
  it('keeps the entered stock until another item is chosen', async () => {
    const user = userEvent.setup()
    mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Receive stock' }))
    const dialog = within(screen.getByRole('dialog', { name: 'Receive stock' }))
    await user.click(await dialog.findByRole('button', { name: rifle.name }))
    fireEvent.change(dialog.getByRole('textbox', { name: 'Serials to record' }), { target: { value: 'SR-9' } })
    const change = dialog.getByRole('button', { name: `Change: ${rifle.name}` })
    await user.click(change)
    expect(dialog.getByRole('button', { name: 'Rounds' })).toBeVisible()
    await user.click(change)
    expect(dialog.queryByRole('button', { name: 'Rounds' })).not.toBeInTheDocument()
    expect(dialog.getByRole('textbox', { name: 'Serials to record' })).toHaveValue('SR-9')
    await user.click(change)
    await user.click(dialog.getByRole('button', { name: 'Rounds' }))
    expect(dialog.getByRole('textbox', { name: 'Quantity' })).toHaveValue('')
  })

  it('keeps the edited safe when Back is pressed, and asks before it drops the entries', async () => {
    const user = userEvent.setup()
    const update = vi.spyOn(api, 'updateArmorySafe').mockResolvedValue(safeOne)
    const page = mount('/holdings/armory?safe=2', '/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Edit safe' }))
    fireEvent.change(screen.getByLabelText(/^Safe name/), { target: { value: 'Night safe' } })
    await page.back()
    await user.click(within(await screen.findByRole('dialog', { name: 'Discard your entries?' })).getByRole('button', { name: 'Cancel' }))
    expect(page.search().get('safe')).toBe('1')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(update).toHaveBeenCalledExactlyOnceWith(1, { name: 'Night safe', work_site: 'Wathbah 1', seen: { name: safeOne.name, work_site: 'Wathbah 1' } })
  })

  it.each([
    ['safe', '/holdings/armory?safe=1', 'Edit safe', /^Safe name/, () => vi.mocked(api.listArmorySafes).mockResolvedValue([{ ...safeOne, name: 'Renamed' }, safeTwo])],
    ['item', '/holdings/armory?item=11', 'Edit item', /^Item name/, () => vi.mocked(api.getArmoryItem).mockResolvedValue({ ...rifle, name: 'Renamed' })],
  ])('shows another keeper\'s change to the same %s before saving over it', async (_, url, action, field, rename) => {
    const user = userEvent.setup()
    const page = mount(url)
    await user.click(await screen.findByRole('button', { name: action }))
    fireEvent.change(screen.getByLabelText(field), { target: { value: 'Mine' } })
    rename()
    await page.refresh()
    expect(screen.getByRole('alert')).toHaveTextContent(/It is now:.*Renamed/)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Keep my changes' }))
    expect(screen.getByLabelText(field)).toHaveValue('Mine')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('keeps another keeper\'s value in a field I did not touch', async () => {
    const user = userEvent.setup()
    const update = vi.spyOn(api, 'updateArmoryItem').mockResolvedValue(rifle)
    const page = mount('/holdings/armory?item=11')
    await user.click(await screen.findByRole('button', { name: 'Edit item' }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Drawing' }), 'Pistol')
    vi.mocked(api.getArmoryItem).mockResolvedValue({ ...rifle, name: 'Renamed' })
    await page.refresh()
    await user.click(screen.getByRole('button', { name: 'Keep my changes' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(update).toHaveBeenCalledExactlyOnceWith(11, {
      name: 'Renamed', category: 'firearms', drawing: 'pistol', seen: { name: 'Renamed', category: 'firearms', drawing: 'rifle' },
    })
  })

  it('keeps another keeper\'s work site when I only renamed the safe', async () => {
    const user = userEvent.setup()
    const update = vi.spyOn(api, 'updateArmorySafe').mockResolvedValue(safeOne)
    const page = mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Edit safe' }))
    fireEvent.change(screen.getByLabelText(/^Safe name/), { target: { value: 'Mine' } })
    vi.mocked(api.listArmorySafes).mockResolvedValue([{ ...safeOne, work_site: 'Wathbah 9' }, safeTwo])
    await page.refresh()
    await user.click(screen.getByRole('button', { name: 'Keep my changes' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(update).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ name: 'Mine', work_site: 'Wathbah 9' }))
  })

  it('answers at once while offline instead of saving later by itself', async () => {
    const user = userEvent.setup()
    const update = vi.spyOn(api, 'updateArmorySafe').mockRejectedValue(new TypeError('Failed to fetch'))
    mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Edit safe' }))
    fireEvent.change(screen.getByLabelText(/^Safe name/), { target: { value: 'Mine' } })
    onlineManager.setOnline(false)
    try {
      await user.click(screen.getByRole('button', { name: 'Save' }))
      expect(await screen.findByRole('alert')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
    } finally {
      onlineManager.setOnline(true)
    }
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('closes an item form for good when the item is denied', async () => {
    const user = userEvent.setup()
    const page = mount('/holdings/armory?item=11')
    await user.click(await screen.findByRole('button', { name: 'Edit item' }))
    vi.mocked(api.getArmoryItem).mockRejectedValue(new ApiError(403, 'forbidden', 'Untranslated'))
    await page.refresh()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    vi.mocked(api.getArmoryItem).mockResolvedValue(rifle)
    await user.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Edit item' })).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('asks before a changed date is dropped', async () => {
    const user = userEvent.setup()
    mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Receive stock' }))
    fireEvent.change(screen.getByLabelText(/^Received on/), { target: { value: '2026-01-02' } })
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByRole('dialog', { name: 'Discard your entries?' })).toBeVisible()
  })

  it('closes only the form on top when Back is pressed', async () => {
    const user = userEvent.setup()
    const page = mount('/holdings/armory', '/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Receive stock' }))
    fireEvent.change(screen.getByLabelText('Reference (optional)'), { target: { value: 'HQ-9' } })
    await user.click(screen.getByRole('button', { name: 'Not listed? Create the item' }))
    expect(await screen.findByRole('dialog', { name: 'Add item' })).toBeVisible()
    await page.back()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add item' })).not.toBeInTheDocument())
    expect(screen.getByLabelText('Reference (optional)')).toHaveValue('HQ-9')
    expect(page.search().get('safe')).toBe('1')
  })

  it('drops both forms when creating an item is denied', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'createArmoryItem').mockRejectedValue(new ApiError(403, 'forbidden', 'Untranslated'))
    mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Receive stock' }))
    fireEvent.change(screen.getByLabelText('Reference (optional)'), { target: { value: 'HQ-9' } })
    await user.click(screen.getByRole('button', { name: 'Not listed? Create the item' }))
    const item = await screen.findByRole('dialog', { name: 'Add item' })
    fireEvent.change(within(item).getByLabelText(/^Item name/), { target: { value: 'Torch' } })
    await user.click(within(item).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(within(item).queryByLabelText(/^Item name/)).not.toBeInTheDocument())
    await user.click(within(item).getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByRole('dialog', { name: 'Receive stock' })).toBeVisible()
    expect(screen.queryByLabelText('Reference (optional)')).not.toBeInTheDocument()
  })

  it('does not open a form again by itself after access comes back', async () => {
    const user = userEvent.setup()
    const page = mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Hand out' }))
    vi.mocked(api.listArmorySafes).mockRejectedValue(new ApiError(403, 'forbidden', 'Untranslated'))
    await page.refresh()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    vi.mocked(api.listArmorySafes).mockResolvedValue([safeOne, safeTwo])
    await user.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Hand out' })).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps the item search behind an open item', async () => {
    const user = userEvent.setup()
    mount()
    await user.click(await screen.findByRole('checkbox', { name: 'Show items not in stock' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'cuf' } })
    await user.click(await screen.findByRole('link', { name: 'Cuffs' }))
    await user.click(await screen.findByRole('link', { name: 'Back to the list' }))
    expect(await screen.findByRole('searchbox')).toHaveValue('cuf')
    expect(screen.getByRole('checkbox', { name: 'Show items not in stock' })).toBeChecked()
  })

  it('keeps loaded stock on screen when a refresh fails', async () => {
    const page = mount()
    expect(await screen.findByRole('link', { name: rifle.name })).toBeVisible()
    vi.mocked(api.listArmoryItems).mockRejectedValue(down())
    await page.refresh()
    expect(await screen.findByText('Could not refresh. Showing the last loaded details.')).toBeVisible()
    expect(screen.getByRole('link', { name: rifle.name })).toBeVisible()
  })

  it('offers a retry when the catalogue behind new stock does not load', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listArmoryItems).mockImplementation(async filters => { if (filters?.safe_id) return [rifle]; throw down() })
    mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Receive stock' }))
    const dialog = screen.getByRole('dialog', { name: 'Receive stock' })
    const retry = await within(dialog).findByRole('button', { name: 'Retry' })
    vi.mocked(api.listArmoryItems).mockResolvedValue([rifle, rounds])
    await user.click(retry)
    expect(await within(dialog).findByRole('button', { name: 'Rounds' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('Changing one serial', () => {
  const url = '/holdings/armory?safe=1&item=11'
  async function writeOff(user: ReturnType<typeof userEvent.setup>) {
    const page = mount(url)
    await user.click(await screen.findByRole('button', { name: /^Change state.*SR-0101/ }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Action' }), 'Write off')
    fireEvent.change(screen.getByRole('textbox', { name: 'Reason (optional)' }), { target: { value: 'Broken' } })
    return page
  }

  it('asks again when the serial changed after the action was chosen', async () => {
    const user = userEvent.setup()
    const move = vi.spyOn(api, 'moveArmorySerial').mockResolvedValue(rifle.serials[0])
    const page = await writeOff(user)
    vi.mocked(api.getArmoryItem).mockResolvedValue({ ...rifle, serials: [{ ...rifle.serials[0], state: 'in_repair', last_posting_id: 9 }] })
    await page.refresh()
    expect(screen.getByRole('alert')).toHaveTextContent(/It is now:.*In repair/)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Choose again' }))
    expect(screen.getByRole('textbox', { name: 'Reason (optional)' })).toHaveValue('Broken')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Action' }), 'Write off')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(move).toHaveBeenCalledExactlyOnceWith(101, expect.objectContaining({ action: 'write_off', expected_state: 'in_repair', expected_posting_id: 9, reason: 'Broken' }))
  })

  it('keeps the form and its reason when the serial leaves the open safe', async () => {
    const user = userEvent.setup()
    const page = await writeOff(user)
    vi.mocked(api.getArmoryItem).mockResolvedValue({ ...rifle, serials: [rifle.serials[1]] })
    await page.refresh()
    expect(screen.getByRole('alert')).toHaveTextContent('This serial is no longer in this list.')
    expect(screen.getByRole('textbox', { name: 'Reason (optional)' })).toHaveValue('Broken')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('settles a weapon that an old count left missing', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getArmoryItem).mockResolvedValue({ ...rifle, serials: [{ ...rifle.serials[0], state: 'missing' }] })
    mount(url)
    await user.click(await screen.findByRole('button', { name: /^Change state/ }))
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(expect.arrayContaining(['Mark lost', 'Write off']))
  })

  it('numbers weapons that were counted without a serial', async () => {
    const user = userEvent.setup()
    const unnumbered = { ...rifle, stock: [{ ...rifle.stock[0], in_safe: 4, unnumbered_qty: 2 }] }
    vi.mocked(api.getArmoryItem).mockResolvedValue(unnumbered)
    const register = vi.spyOn(api, 'registerArmorySerials').mockResolvedValue(rifle)
    mount(url)
    expect(await screen.findByText('Without a serial: 2')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Record serials' }))
    const entry = screen.getByRole('textbox', { name: 'Serials to record' })
    fireEvent.change(entry, { target: { value: 'a1 a2 a3' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(entry, { target: { value: 'a1 a2' } })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(register).toHaveBeenCalledExactlyOnceWith(11, { safe_id: 1, serial_codes: ['A1', 'A2'] })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
})

describe('Handing out', () => {
  async function openHandOut(user: ReturnType<typeof userEvent.setup>) {
    mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Hand out' }))
    const dialog = screen.getByRole('dialog', { name: 'Hand out' })
    return { dialog, save: within(dialog).getByRole('button', { name: 'Hand out' }) }
  }
  async function choosePerson(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) {
    await user.type(within(dialog).getByRole('searchbox', { name: 'Taken by' }), 'Guard')
    await user.click(await within(dialog).findByRole('button', { name: /Test Guard One/ }))
  }

  it('hands several numbered weapons and rounds to one person, then opens the paper', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(api, 'createArmoryHanding').mockResolvedValue(handing)
    const { dialog, save } = await openHandOut(user)
    expect(save).toBeDisabled()
    await choosePerson(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    await user.click(await within(dialog).findByRole('button', { name: 'Choose all' }))
    // Advisory only: a missing licence is shown, and the handing can still be saved.
    expect(within(dialog).getByText(/This status is saved with the record/)).toHaveTextContent(/Licence status: Missing.*No weapons course on record/)
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Quantity: Rounds' }), { target: { value: '61' } })
    expect(save).toBeDisabled()
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Quantity: Rounds' }), { target: { value: '30' } })
    await user.click(save)

    expect(create).toHaveBeenCalledExactlyOnceWith({
      request_id: expect.any(String), safe_id: 1, employee_id: holder.employee_id, handed_on: orgToday(), note: null,
      lines: [{ item_id: 11, qty: 1, serial_id: 101 }, { item_id: 11, qty: 1, serial_id: 102 }, { item_id: 12, qty: 30 }],
    })
    expect(await screen.findByRole('heading', { name: `Handed out: ${holder.name_en}` })).toBeVisible()
    expect(screen.getByText('Items handed out. Print the paper, sign it, then upload it.')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Receive back' }))
    expect(screen.queryByText('Items handed out. Print the paper, sign it, then upload it.')).not.toBeInTheDocument()
  })

  it('follows a paper that was saved in another safe', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'createArmoryHanding').mockResolvedValue({ ...handing, id: 41, record_ref: 'HO-0041', safe: { ...handing.safe, id: 2 } })
    const page = mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Hand out' }))
    const dialog = screen.getByRole('dialog', { name: 'Hand out' })
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Safe' }), { target: { value: '2' } })
    await choosePerson(user, dialog)
    fireEvent.change(await within(dialog).findByRole('textbox', { name: 'Quantity: Rounds' }), { target: { value: '3' } })
    await user.click(within(dialog).getByRole('button', { name: 'Hand out' }))
    await waitFor(() => expect(page.search().get('paper')).toBe('41'))
    expect(page.search().get('safe')).toBe('2')
  })

  it('keeps the form and names what left the safe after a conflict', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'createArmoryHanding').mockRejectedValue(new ApiError(409, 'armory_serial_unavailable', 'Untranslated', { serial_id: 101 }))
    const { dialog, save } = await openHandOut(user)
    await choosePerson(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    await user.click(await within(dialog).findByRole('button', { name: 'Choose all' }))
    vi.mocked(api.getArmoryItem).mockResolvedValue({ ...rifle, serials: rifle.serials.map(serial => serial.id === 101 ? { ...serial, state: 'in_custody' } : serial) })
    await user.click(save)

    expect(await within(dialog).findByText('This serial is no longer available. Review the refreshed list.')).toBeVisible()
    expect(await within(dialog).findByText(/^Some of this is no longer in the safe/, { selector: '[role=alert]' })).toBeVisible()
    await waitFor(() => expect(save).toBeDisabled())
    await user.click(within(dialog).getByRole('button', { name: 'Remove what is not available' }))
    expect(within(dialog).getByRole('checkbox', { name: 'SR-0102' })).toBeChecked()
    expect(save).toBeEnabled()
    expect(within(dialog).getByText(holder.name_en)).toBeVisible()
  })

  it('sends the same handing again when no answer came back', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(api, 'createArmoryHanding').mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const { dialog, save } = await openHandOut(user)
    await choosePerson(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    await user.click(await within(dialog).findByRole('checkbox', { name: 'SR-0101' }))
    // It was saved after all: the refreshed stock no longer holds the serial.
    vi.mocked(api.getArmoryItem).mockResolvedValue({ ...rifle, serials: [rifle.serials[1]] })
    await user.click(save)
    expect(await within(dialog).findByText(/It will not be saved twice/)).toBeVisible()
    await waitFor(() => expect(within(dialog).queryByRole('checkbox', { name: 'SR-0101' })).not.toBeInTheDocument())
    expect(within(dialog).getByRole('checkbox', { name: 'SR-0102' })).toBeDisabled()
    expect(within(dialog).queryByText(/^Some of this is no longer/)).not.toBeInTheDocument()

    create.mockResolvedValue(handing)
    await user.click(save)
    expect(await screen.findByRole('heading', { name: `Handed out: ${holder.name_en}` })).toBeVisible()
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0])
    expect(create.mock.calls[0][0].request_id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('offers a retry when the serials of an item do not load', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getArmoryItem).mockRejectedValue(down())
    const { dialog } = await openHandOut(user)
    await user.click(await within(dialog).findByRole('button', { name: 'Choose' }))
    const retry = await within(dialog).findByRole('button', { name: 'Retry' })
    expect(within(dialog).queryByText('Loading…')).not.toBeInTheDocument()
    vi.mocked(api.getArmoryItem).mockResolvedValue(rifle)
    await user.click(retry)
    expect(await within(dialog).findByRole('checkbox', { name: 'SR-0101' })).toBeVisible()
  })

  it('drops the entries for good when the serials are denied', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getArmoryItem).mockRejectedValue(new ApiError(403, 'forbidden', 'Untranslated'))
    const { dialog } = await openHandOut(user)
    await choosePerson(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    await waitFor(() => expect(within(dialog).queryByText(holder.name_en)).not.toBeInTheDocument())
    vi.mocked(api.getArmoryItem).mockResolvedValue(rifle)
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Hand out' })).not.toBeInTheDocument()
  })

  it('does not save when Enter is pressed in the item filter', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(api, 'createArmoryHanding').mockResolvedValue(handing)
    const many = Array.from({ length: 9 }, (_, index) => ({ ...rounds, id: 200 + index, name: `Item ${'ABCDEFGHI'[index]}` }))
    vi.mocked(api.listArmoryItems).mockResolvedValue(many)
    const { dialog, save } = await openHandOut(user)
    await choosePerson(user, dialog)
    await user.type(await within(dialog).findByRole('textbox', { name: 'Quantity: Item A' }), '1{Enter}')
    expect(save).toBeEnabled()
    await user.type(within(dialog).getByRole('searchbox', { name: 'Search items' }), 'Item B{Enter}')
    expect(create).not.toHaveBeenCalled()
  })

  it('never hides serials behind a search that is out of reach', async () => {
    const user = userEvent.setup()
    const stocked = (count: number) => ({ ...rifle, serials: Array.from({ length: count }, (_, index) => ({ ...rifle.serials[0], id: 300 + index, serial_code: `SR-030${index}` })) })
    vi.mocked(api.getArmoryItem).mockResolvedValue(stocked(9))
    const page = mount('/holdings/armory?safe=1')
    await user.click(await screen.findByRole('button', { name: 'Hand out' }))
    const dialog = within(screen.getByRole('dialog', { name: 'Hand out' }))
    await user.click(await dialog.findByRole('button', { name: 'Choose' }))
    await user.type(await dialog.findByRole('searchbox', { name: 'Search serials' }), '0301')
    vi.mocked(api.getArmoryItem).mockResolvedValue(stocked(8))
    await page.refresh()
    await user.clear(dialog.getByRole('searchbox', { name: 'Search serials' }))
    expect(dialog.getAllByRole('checkbox', { name: /^SR-/ })).toHaveLength(8)
  })

  it('never hides items behind a filter that is out of reach', async () => {
    const user = userEvent.setup()
    const many = Array.from({ length: 9 }, (_, index) => ({ ...rounds, id: 200 + index, name: `Item ${'ABCDEFGHI'[index]}` }))
    vi.mocked(api.listArmoryItems).mockImplementation(async filters => filters?.safe_id === 2 ? [cuffsInStock] : many)
    const { dialog } = await openHandOut(user)
    fireEvent.change(await within(dialog).findByRole('textbox', { name: 'Quantity: Item A' }), { target: { value: '999' } })
    const filter = within(dialog).getByRole('searchbox', { name: 'Search items' })
    fireEvent.change(filter, { target: { value: 'nothing' } })
    // The row that blocks saving stays in reach.
    expect(within(dialog).getByText('Item A')).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: 'Remove what is not available' }))
    expect(within(dialog).getByText('No items match.')).toBeVisible()
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Safe' }), '2')
    expect(await within(dialog).findByText('Cuffs')).toBeVisible()
  })

  it('judges the licence and the batches on the day of the handing', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listArmoryPeople).mockResolvedValue([{ ...candidate, course_round: 1, licence_status: 'expired', licence_expires_on: '2026-01-10' }])
    const spray: ArmoryItemDetailRead = { ...cuffs, id: 14, name: 'Spray', kind: 'expiry', totals: { ...cuffs.totals, in_safe: 5, expired_qty: 5 },
      batches: [{ batch: { id: 81, batch_ref: 'B1', expires_on: '2026-01-10' }, safe: safeOne, on_hand: 5, status: 'expired' }] }
    vi.mocked(api.listArmoryItems).mockResolvedValue([rifle, spray])
    vi.mocked(api.getArmoryItem).mockImplementation(async id => id === 14 ? spray : rifle)
    const { dialog } = await openHandOut(user)
    await choosePerson(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    await user.click(await within(dialog).findByRole('checkbox', { name: 'SR-0101' }))
    expect(within(dialog).getByText(/^Licence status/)).toHaveTextContent('Expired')
    expect(within(dialog).queryByText('Spray')).not.toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText(/^Handed out on/), { target: { value: '2026-01-09' } })
    expect(within(dialog).getByText(/^Licence status/)).toHaveTextContent('Expiring')
    expect(within(dialog).getByText('Spray').closest('li')).toHaveTextContent('In safe: 5')
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    expect(await within(dialog).findByRole('textbox', { name: 'Quantity: Spray B1' })).toBeVisible()
  })

  it('drops the entries when a read is denied after a failed save', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'createArmoryHanding').mockRejectedValue(new ApiError(409, 'armory_insufficient_stock', 'Untranslated'))
    const { dialog, save } = await openHandOut(user)
    await choosePerson(user, dialog)
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Quantity: Rounds' }), { target: { value: '1' } })
    await user.click(save)
    expect(await within(dialog).findByText(/^Not enough stock is available/)).toBeVisible()
    vi.mocked(api.getArmoryItem).mockRejectedValue(new ApiError(401, 'unauthorized', 'Untranslated'))
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    await waitFor(() => expect(within(dialog).queryByText(holder.name_en)).not.toBeInTheDocument())
  })

  it.each(['اطلاق', 'إِطلاق', '٩'])('finds an Arabic item name by its everyday spelling (%s)', async typed => {
    const user = userEvent.setup()
    const others = Array.from({ length: 9 }, (_, index) => ({ ...rounds, id: 200 + index, name: `Other ${'ABCDEFGHI'[index]}` }))
    vi.mocked(api.listArmoryItems).mockResolvedValue([...others, { ...rounds, id: 300, name: 'محول إطلاق 9' }])
    const { dialog } = await openHandOut(user)
    fireEvent.change(await within(dialog).findByRole('searchbox', { name: 'Search items' }), { target: { value: typed } })
    expect(within(dialog).getByText('محول إطلاق 9')).toBeVisible()
    expect(within(dialog).queryByText('Other A')).not.toBeInTheDocument()
  })

  it('warns about a missing course when the licence is valid', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listArmoryPeople).mockResolvedValue([{ ...candidate, licence_status: 'valid', licence_expires_on: '2099-01-01' }])
    const { dialog } = await openHandOut(user)
    await choosePerson(user, dialog)
    expect(within(dialog).queryByText(/No weapons course on record/)).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    await user.click(await within(dialog).findByRole('checkbox', { name: 'SR-0101' }))
    expect(within(dialog).getByText(/This status is saved with the record/)).toHaveTextContent(/^No weapons course on record\./)
  })

  it('asks before discarding entries and drops them when access is lost', async () => {
    const user = userEvent.setup()
    const { dialog } = await openHandOut(user)
    await choosePerson(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    const confirm = await screen.findByRole('dialog', { name: 'Discard your entries?' })
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(within(dialog).getByText(holder.name_en)).toBeVisible()

    vi.spyOn(api, 'createArmoryHanding').mockRejectedValue(new ApiError(403, 'forbidden', 'Untranslated'))
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Quantity: Rounds' }), { target: { value: '1' } })
    await user.click(within(dialog).getByRole('button', { name: 'Hand out' }))
    await waitFor(() => expect(within(dialog).queryByText(holder.name_en)).not.toBeInTheDocument())
    expect(within(dialog).queryByRole('button', { name: 'Hand out' })).not.toBeInTheDocument()
  })
})

describe('Papers', () => {
  const open = '/holdings/armory?tab=papers&paper=40'

  it('receives part back and closes used rounds', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(api, 'createArmoryReturn').mockResolvedValue({ ...handing, id: 42, kind: 'return', state: 'closed', handing_id: 40 })
    mount(open)
    await user.click(await screen.findByRole('button', { name: 'Receive back' }))
    const dialog = screen.getByRole('dialog', { name: 'Receive back' })
    const save = within(dialog).getByRole('button', { name: 'Receive back' })
    expect(save).toBeDisabled()
    await user.click(within(dialog).getByRole('checkbox', { name: `Came back: ${rifle.name} SR-0102` }))
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Quantity: Rounds' }), { target: { value: '12' } })
    await user.click(within(dialog).getByRole('checkbox', { name: 'The rest was used up or will not come back' }))
    await user.click(save)

    expect(create).toHaveBeenCalledExactlyOnceWith(40, { request_id: expect.any(String), returned_on: orgToday(), note: null, lines: [
      { line_id: 72, expected_remaining_qty: 1, qty: 1, close_rest: false },
      { line_id: 73, expected_remaining_qty: 30, qty: 12, close_rest: true },
    ] })
  })

  it.each([['a newer paper is saved', false], ['the list gives way to a narrow screen', true]])('keeps an open return when %s', async (_, narrow) => {
    const user = userEvent.setup()
    const page = mount('/holdings/armory?tab=papers')
    await user.click(await screen.findByRole('button', { name: 'Receive back' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Quantity: Rounds' }), { target: { value: '12' } })
    vi.mocked(api.listArmoryPapers).mockResolvedValue({ items: [{ ...handing, id: 41 }, handing], page: 1, page_size: 50, total: 2 })
    screenSize.mobile = narrow
    await page.refresh()
    expect(screen.getByRole('textbox', { name: 'Quantity: Rounds' })).toHaveValue('12')
    expect(page.search().get('paper')).toBe('40')
  })

  it('keeps reading the same paper when a newer one is saved, and follows a new filter', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getArmoryPaper).mockImplementation(async id => ({ ...handing, id, record_ref: `HO-00${id}` }))
    const page = mount('/holdings/armory?tab=papers')
    expect(await screen.findByRole('button', { name: 'Receive back' })).toBeVisible()
    vi.mocked(api.listArmoryPapers).mockResolvedValue({ items: [{ ...handing, id: 41, record_ref: 'HO-0041' }, handing], page: 1, page_size: 50, total: 2 })
    await page.refresh()
    expect(api.getArmoryPaper).not.toHaveBeenCalledWith(41)
    await user.click(screen.getByRole('button', { name: 'Handed out' }))
    await waitFor(() => expect(api.getArmoryPaper).toHaveBeenCalledWith(41))
  })

  it('keeps the listed papers when a refresh fails', async () => {
    const page = mount('/holdings/armory?tab=papers')
    expect(await screen.findByRole('button', { name: /HO-0040/ })).toBeVisible()
    vi.mocked(api.listArmoryPapers).mockRejectedValue(down())
    await page.refresh()
    expect(await screen.findByText('Could not refresh. Showing the last loaded details.')).toBeVisible()
    expect(screen.getByRole('button', { name: /HO-0040/ })).toBeVisible()
  })

  it('returns only what the keeper saw as still out', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(api, 'createArmoryReturn').mockResolvedValue({ ...handing, id: 42, kind: 'return', state: 'closed', handing_id: 40 })
    const page = mount(open)
    await user.click(await screen.findByRole('button', { name: 'Receive back' }))
    const dialog = screen.getByRole('dialog', { name: 'Receive back' })
    const quantity = within(dialog).getByRole('textbox', { name: 'Quantity: Rounds' })
    fireEvent.change(quantity, { target: { value: '28' } })
    await user.click(within(dialog).getByRole('checkbox', { name: 'The rest was used up or will not come back' }))
    // Another keeper takes five of them back meanwhile.
    servePaper({ ...handing, lines: handing.lines.map(line => line.id === 73 ? { ...line, remaining_qty: 25 } : line) })
    await page.refresh()
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Still out now: 25.')
    expect(within(dialog).getByRole('button', { name: 'Receive back' })).toBeDisabled()
    await user.click(within(dialog).getByRole('button', { name: 'Clear' }))
    fireEvent.change(quantity, { target: { value: '25' } })
    await user.click(within(dialog).getByRole('button', { name: 'Receive back' }))
    expect(create).toHaveBeenCalledExactlyOnceWith(40, expect.objectContaining({ lines: [{ line_id: 73, expected_remaining_qty: 25, qty: 25, close_rest: false }] }))
  })

  it('closes a weapon that its holder lost, and prints it as not returned', async () => {
    const user = userEvent.setup()
    const back: ArmoryPaperRead = { ...handing, id: 42, kind: 'return', state: 'closed', handing_id: 40, lines: [
      { ...handing.lines[0], remaining_qty: null, not_returned_qty: 0 }, { ...handing.lines[1], qty: 0, remaining_qty: null, not_returned_qty: 1 },
    ] }
    const create = vi.spyOn(api, 'createArmoryReturn').mockResolvedValue(back)
    mount(open)
    await user.click(await screen.findByRole('button', { name: 'Receive back' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Quantity: Rounds' }), { target: { value: '12' } })
    await user.click(screen.getByRole('checkbox', { name: `Lost, will not come back: ${rifle.name} SR-0102` }))
    // Fills only what is still blank.
    await user.click(screen.getByRole('button', { name: 'Everything came back' }))
    vi.mocked(api.getArmoryPaper).mockImplementation(async id => id === 42 ? back : handing)
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Receive back' }))
    expect(create).toHaveBeenCalledExactlyOnceWith(40, expect.objectContaining({ lines: [
      { line_id: 71, expected_remaining_qty: 1, qty: 1, close_rest: false }, { line_id: 72, expected_remaining_qty: 1, qty: 0, close_rest: true },
      { line_id: 73, expected_remaining_qty: 30, qty: 12, close_rest: false },
    ] }))
    await user.click(await screen.findByRole('button', { name: 'Print receiving paper' }))
    const sheet = await screen.findByRole('article')
    // Nobody signs that a lost weapon was received.
    expect(within(sheet).getByText(/Items marked "Not returned" did not come back\.$/)).toBeInTheDocument()
    expect(within(sheet).queryByText(/above-mentioned items were received/)).not.toBeInTheDocument()
    const rows = within(sheet).getAllByRole('row').map(row => row.textContent)
    expect(rows).toContainEqual(expect.stringMatching(new RegExp(`^1${rifle.name}Not returned .*: SR-0102 SR-0101 1$`)))
  })

  it('still opens the signed copy of a cancelled paper, but takes no new one', async () => {
    servePaper({ ...handing, state: 'cancelled', file: { name: 'signed.pdf', media_type: 'application/pdf', size: 8, uploaded_at: '2026-01-05T09:00:00Z' } })
    mount(open)
    expect(await screen.findByRole('button', { name: 'View signed paper' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Replace' })).not.toBeInTheDocument()
  })

  it('lists recorded serials without a paper to sign', async () => {
    servePaper({ ...handing, kind: 'serials', state: 'closed', person: null, record_ref: 'SR-0040' })
    mount(open)
    expect(await screen.findByRole('button', { name: 'Cancel paper' })).toBeVisible()
    expect(screen.queryByText('No signed paper yet')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^(Print|Upload)/ })).not.toBeInTheDocument()
  })

  it('prints how many units of each batch came back and did not', async () => {
    const spray = { id: 14, name: 'Spray', kind: 'expiry', category: 'nonlethal', drawing: 'spray' } as const
    const batch = (id: number, batch_ref: string, qty: number, lost: number | null = null) => ({ id, item: spray, qty, remaining_qty: null, not_returned_qty: lost, serial_code: null, batch: { id, batch_ref, expires_on: '2099-01-01' } })
    servePaper({ ...handing, kind: 'return', state: 'closed', lines: [batch(81, 'A', 3, 2), batch(82, 'B', 10, 10)] })
    mount(`${open}&print=1`)
    const rows = within(await screen.findByRole('article')).getAllByRole('row').map(row => row.textContent)
    expect(rows).toContainEqual(expect.stringMatching(/^1SprayNot returned .*: A × 2, B × 10 A × 3, B × 10 13$/))
  })

  it('names the site that holds the items of an old handing', async () => {
    servePaper({ ...handing, person: null, held_at: safeTwo })
    mount(open)
    expect(await screen.findByRole('heading', { name: 'Handed out: Wathbah 2 · Gate box' })).toBeVisible()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Print handing paper' }))
    expect(within(await screen.findByRole('article')).getAllByText('Wathbah 2 · Gate box')).toHaveLength(2)
  })

  it('uploads the signed paper, then offers it to view', async () => {
    const user = userEvent.setup()
    const scan = new File(['%PDF-1.4'], 'signed.pdf', { type: 'application/pdf' })
    const signed: ArmoryPaperRead = { ...handing, file: { name: 'signed.pdf', media_type: 'application/pdf', size: 8, uploaded_at: '2026-01-05T09:00:00Z' } }
    const upload = vi.spyOn(api, 'uploadArmoryPaperFile').mockImplementation(async () => { servePaper(signed); return signed })
    const show = vi.spyOn(files, 'saveOrShareBlob').mockImplementation(() => {})
    vi.spyOn(api, 'getArmoryPaperFile').mockResolvedValue(new Blob(['%PDF-1.4']))
    mount(open)
    await user.upload(await screen.findByLabelText('Upload signed paper', { selector: 'input' }), scan)
    expect(upload).toHaveBeenCalledExactlyOnceWith(40, scan, null)
    await user.click(await screen.findByRole('button', { name: 'View signed paper' }))
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.any(Blob), 'signed.pdf', { openInTab: true }))
  })

  it('reports a failed upload after another paper was opened', async () => {
    const user = userEvent.setup()
    const other: ArmoryPaperRead = { ...handing, id: 41, record_ref: 'HO-0041' }
    vi.mocked(api.getArmoryPaper).mockImplementation(async id => id === 41 ? other : handing)
    vi.mocked(api.listArmoryPapers).mockResolvedValue({ items: [other, handing], page: 1, page_size: 50, total: 2 })
    let fail: (reason: Error) => void = () => {}
    vi.spyOn(api, 'uploadArmoryPaperFile').mockReturnValue(new Promise((_, reject) => { fail = reject }))
    const notice = vi.spyOn(toast, 'error').mockReturnValue('id')
    const page = mount(open)
    await user.upload(await screen.findByLabelText('Upload signed paper', { selector: 'input' }), new File(['%PDF-1.4'], 'signed.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('button', { name: /HO-0041/ }))
    await waitFor(() => expect(page.search().get('paper')).toBe('41'))
    await screen.findByRole('button', { name: 'Upload signed paper' })
    await act(async () => { fail(new ApiError(409, 'armory_scan_changed', 'Untranslated')) })
    expect(notice).toHaveBeenCalledExactlyOnceWith(`The signed paper for ${handing.record_ref} was not uploaded. Another keeper uploaded a signed paper meanwhile. View it before you replace it.`)
  })

  it('replaces only the scan that was on screen when the keeper chose to', async () => {
    const user = userEvent.setup()
    const scanned = (uploaded_at: string): ArmoryPaperRead => ({ ...handing, file: { name: 'signed.pdf', media_type: 'application/pdf', size: 8, uploaded_at } })
    servePaper(scanned('2026-01-05T09:00:00Z'))
    const upload = vi.spyOn(api, 'uploadArmoryPaperFile').mockResolvedValue(handing)
    const page = mount(open)
    await user.click(await screen.findByRole('button', { name: 'Replace' }))
    servePaper(scanned('2026-01-06T09:00:00Z'))
    await page.refresh()
    const scan = new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' })
    fireEvent.change(screen.getByLabelText('Upload signed paper', { selector: 'input' }), { target: { files: [scan] } })
    await waitFor(() => expect(upload).toHaveBeenCalledExactlyOnceWith(40, scan, '2026-01-05T09:00:00Z'))
  })

  it('needs a reason to cancel a paper', async () => {
    const user = userEvent.setup()
    const cancel = vi.spyOn(api, 'cancelArmoryPaper').mockResolvedValue({ ...handing, state: 'cancelled' })
    mount(open)
    await user.click(await screen.findByRole('button', { name: 'Cancel paper' }))
    const dialog = screen.getByRole('dialog', { name: 'Cancel paper' })
    expect(within(dialog).getByRole('button', { name: 'Cancel paper' })).toBeDisabled()
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reason' }), { target: { value: 'Wrong person' } })
    await user.click(within(dialog).getByRole('button', { name: 'Cancel paper' }))
    expect(cancel).toHaveBeenCalledExactlyOnceWith(40, 'Wrong person')
  })

  it('prints a long serial list once, counted, under its item', async () => {
    const codes = Array.from({ length: 25 }, (_, index) => `SR-${1001 + index}`)
    servePaper({ ...handing, lines: codes.map((serial_code, index) => ({ ...handing.lines[0], id: 100 + index, serial_code })) })
    mount(`${open}&print=1`)
    const sheet = await screen.findByRole('article')
    const rows = within(sheet).getAllByRole('row').map(row => row.textContent)
    expect(rows).toContainEqual(expect.stringMatching(new RegExp(`^1${rifle.name}Listed below .*25$`)))
    for (const code of codes) expect(within(sheet).getAllByText(code)).toHaveLength(1)
    expect(within(sheet).getByText('SR-1025').closest('tr')).toHaveTextContent(/^25SR-1025$/)
  })

  it.each(['en', 'ar'])('prints one bilingual sheet with a row per item and every serial (%s)', async language => {
    await i18n.changeLanguage(language)
    mount(`${open}&print=1`)
    const sheet = await screen.findByRole('article', { name: 'Acknowledgment Form HO-0040' })
    expect(within(sheet).getByText('استلام المواد')).toBeInTheDocument()
    const rows = within(sheet).getAllByRole('row').map(row => row.textContent)
    expect(rows).toContain(`1${rifle.name}SR-0101, SR-0102 2`)
    expect(rows).toContain('2Rounds30')
    expect(within(sheet).getByText(holder.name_ar!)).toBeInTheDocument()
    expect(within(sheet).getByText('Test Keeper')).toBeInTheDocument()
  })

  it.each([['gssg', 'GSSG', 'GLOBAL SECURITY SERVICES GROUP'], ['protect', 'PROTECT', 'PROTECT SECURITY VITAL INSTALLATIONS']] as const)('reprints on the %s letterhead it was issued on', async (stationery, name, company) => {
    servePaper({ ...handing, stationery })
    mount(`${open}&print=1`)
    const sheet = await screen.findByRole('article', { name: 'Acknowledgment Form HO-0040' })
    expect(within(sheet).getByRole('img', { name })).toBeInTheDocument()
    expect(within(sheet).getByText(company)).toBeInTheDocument()
  })

  it('leaves the preview behind when Back is pressed on the paper', async () => {
    const user = userEvent.setup()
    const page = mount('/holdings/armory?tab=store', open)
    await user.click(await screen.findByRole('button', { name: 'Print handing paper' }))
    await user.click(await screen.findByRole('button', { name: 'Back to the paper' }))
    expect(await screen.findByRole('button', { name: 'Print handing paper' })).toBeVisible()
    await page.back()
    expect(screen.queryByRole('article')).not.toBeInTheDocument()
  })

  it('does not print a cancelled paper from a saved preview link', async () => {
    servePaper({ ...handing, state: 'cancelled' })
    mount(`${open}&print=1`)
    expect(await screen.findByRole('heading', { level: 2, name: /Handed out/ })).toBeVisible()
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('prints the reference and the note on separate lines', async () => {
    servePaper({ ...handing, reference: 'INV-12', note: 'سلاح Glock جديد' })
    mount(`${open}&print=1`)
    const sheet = await screen.findByRole('article')
    expect(within(sheet).getByText('INV-12')).toBeInTheDocument()
    expect(within(sheet).getByText('سلاح Glock جديد')).toBeInTheDocument()
  })
})
