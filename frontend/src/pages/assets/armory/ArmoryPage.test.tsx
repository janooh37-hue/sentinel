import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError, type ArmoryPaperRead } from '@/lib/api'
import i18n from '@/lib/i18n'
import * as files from '@/lib/pwaFileTransfer'

import { candidate, cuffs, handing, holder, rifle, rounds, safeOne, safeTwo } from './armoryFixtures'
import { orgToday } from './armoryFormat'
import { ArmoryPage } from './ArmoryPage'

const access = vi.hoisted(() => ({ edit: true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => cap !== 'armory.edit' || access.edit, isLoading: false }),
}))
vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ user: { id: 1, email: 'keeper@example.test', employee_id: 'T-0009' }, status: 'authed' }),
}))

function mount(url = '/holdings/armory') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}><I18nextProvider i18n={i18n}>
      <MemoryRouter initialEntries={[url]}><ArmoryPage /></MemoryRouter>
    </I18nextProvider></QueryClientProvider>,
  )
}

/** The page reads one paper and the list from the same record. */
function servePaper(paper: ArmoryPaperRead) {
  vi.mocked(api.getArmoryPaper).mockResolvedValue(paper)
  vi.mocked(api.listArmoryPapers).mockResolvedValue({ items: [paper], page: 1, page_size: 50, total: 1 })
}

beforeEach(async () => {
  access.edit = true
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
    expect(update).toHaveBeenCalledExactlyOnceWith(1, { name: 'New name', work_site: 'Wathbah 1' })
    expect(await screen.findByText('Safe saved.')).toBeVisible()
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
    await within(dialog).findByRole('option', { name: rifle.name })
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Item' }), rifle.name)
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Serials to record' }), { target: { value: 'sr-1 sr-1' } })
    expect(save).toBeDisabled()
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Serials to record' }), { target: { value: 'sr-1\nsr-٢' } })
    await user.click(within(dialog).getByRole('button', { name: 'Add another item' }))
    await user.selectOptions(within(dialog).getAllByRole('combobox', { name: 'Item' })[1], 'Rounds')
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Quantity' }), { target: { value: '٦٠' } })
    servePaper(receipt)
    await user.click(save)

    expect(create).toHaveBeenCalledExactlyOnceWith({
      safe_id: 1, received_on: orgToday(), source: 'supplier', reference: null, note: null,
      lines: [
        { item_id: 11, entry: { type: 'serial', serial_codes: ['SR-1', 'SR-2'] } },
        { item_id: 12, entry: { type: 'quantity', qty: 60 } },
      ],
    })
    expect(await screen.findByRole('button', { name: 'Print receiving paper' })).toBeVisible()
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
    expect(within(dialog).getByText(/This status is saved with the record/)).toBeVisible()
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Quantity: Rounds' }), { target: { value: '61' } })
    expect(save).toBeDisabled()
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Quantity: Rounds' }), { target: { value: '30' } })
    await user.click(save)

    expect(create).toHaveBeenCalledExactlyOnceWith({
      safe_id: 1, employee_id: holder.employee_id, handed_on: orgToday(), note: null,
      lines: [{ item_id: 11, qty: 1, serial_id: 101 }, { item_id: 11, qty: 1, serial_id: 102 }, { item_id: 12, qty: 30 }],
    })
    expect(await screen.findByRole('heading', { name: `Handed out: ${holder.name_en}` })).toBeVisible()
    expect(screen.getByText('Items handed out. Print the paper, sign it, then upload it.')).toBeVisible()
  })

  it('keeps the form and names what left the safe after a conflict', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'createArmoryHanding').mockRejectedValue(new ApiError(409, 'armory_serial_unavailable', 'Untranslated', { serial_id: 101 }))
    const { dialog, save } = await openHandOut(user)
    await choosePerson(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    await user.click(await within(dialog).findByRole('checkbox', { name: 'SR-0101' }))
    vi.mocked(api.getArmoryItem).mockResolvedValue({ ...rifle, serials: rifle.serials.map(serial => serial.id === 101 ? { ...serial, state: 'in_custody' } : serial) })
    await user.click(save)

    expect(await within(dialog).findByText('This serial is no longer available. Review the refreshed list.')).toBeVisible()
    expect(await within(dialog).findByText(/^Some of this is no longer in the safe/, { selector: '[role=alert]' })).toBeVisible()
    await waitFor(() => expect(save).toBeDisabled())
    await user.click(within(dialog).getByRole('button', { name: 'Clear' }))
    await user.click(within(dialog).getByRole('checkbox', { name: 'SR-0102' }))
    expect(save).toBeEnabled()
    expect(within(dialog).getByText(holder.name_en)).toBeVisible()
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

    expect(create).toHaveBeenCalledExactlyOnceWith(40, { returned_on: orgToday(), note: null, lines: [
      { line_id: 72, expected_remaining_qty: 1, qty: 1, close_rest: false },
      { line_id: 73, expected_remaining_qty: 30, qty: 12, close_rest: true },
    ] })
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
    expect(upload).toHaveBeenCalledExactlyOnceWith(40, scan)
    await user.click(await screen.findByRole('button', { name: 'View signed paper' }))
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.any(Blob), 'signed.pdf', { openInTab: true }))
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
