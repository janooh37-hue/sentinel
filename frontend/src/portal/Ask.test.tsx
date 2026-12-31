import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { shrinkPhoto } from '@/lib/shrinkPhoto'
import { portal, PortalError, type Me, type MyRequest, type Service } from './api'
import { PortalApp } from './PortalApp'
import { resetSession } from './session'
import { STRINGS } from './strings'

vi.mock('@/lib/shrinkPhoto', () => ({ shrinkPhoto: vi.fn() }))

const ME: Me = {
  employee_id: 'G9004',
  name_en: 'Huda Kareem',
  name_ar: 'هدى كريم',
  language: 'en',
  mobile_hint: '003',
  documents: [
    { doc_type: 'uae_id', on_file: true, expiry_date: '2027-01-13', days_remaining: 12 },
    { doc_type: 'passport', on_file: true, expiry_date: '2030-01-13', days_remaining: 1100 },
  ],
  balance: { annual_remaining: 18.4, annual_total: 30, annual_taken: 12, sick_remaining: 90, eligible: true },
  pending_requests: 0,
  pending_fields: [],
}

const TRANSFER: Service = {
  key: 'salary_transfer',
  fields: [
    { key: 'bank_name', kind: 'text', required: true, options: [] },
    { key: 'iban', kind: 'iban', required: true, options: [] },
  ],
  papers: [
    { key: 'iban_letter', required: true, may_lack: false, only_if: null },
    { key: 'old_bank_clearance', required: true, may_lack: true, only_if: null },
  ],
}

const LETTER: Service = {
  key: 'letter',
  fields: [{ key: 'message', kind: 'note', required: true, options: [] }],
  papers: [],
}

const ADVANCE: Service = {
  key: 'salary_advance',
  fields: [
    { key: 'requested_amount', kind: 'number', required: true, options: [] },
    { key: 'advance_purpose', kind: 'text', required: true, options: [] },
  ],
  papers: [],
}

const SENT_REQUEST: MyRequest = { id: 1, kind: 'letter', status: 'pending', created_at: '2026-12-31T08:00:00' }

const activeUrls = new Set<string>()
const urlStatics = URL as unknown as Record<string, unknown>
const originalCreate = urlStatics.createObjectURL
const originalRevoke = urlStatics.revokeObjectURL
let urlCount = 0

beforeEach(() => {
  vi.restoreAllMocks()
  resetSession()
  localStorage.clear()
  localStorage.setItem('gssg.me.lang', 'en')
  window.history.replaceState(null, '', '/')
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  activeUrls.clear()
  urlCount = 0
  urlStatics.createObjectURL = vi.fn(() => {
    const url = `blob:test-${++urlCount}`
    activeUrls.add(url)
    return url
  })
  urlStatics.revokeObjectURL = vi.fn((url: string) => {
    activeUrls.delete(url)
  })
  vi.mocked(shrinkPhoto).mockReset().mockImplementation(async (file) => file)
})

afterEach(() => {
  urlStatics.createObjectURL = originalCreate
  urlStatics.revokeObjectURL = originalRevoke
  vi.useRealTimers()
})

it('keeps an unfinished salary transfer, including its files, across Back and Forward', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([TRANSFER])
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'All services' }))
  await user.click(await screen.findByRole('button', { name: /Move my salary to another bank/ }))
  await user.type(await screen.findByLabelText('Name of the new bank'), 'New Bank')
  await user.type(screen.getByLabelText(/New account/), '070331234567890123456')
  const letter = new File(['%PDF-'], 'my iban.pdf', { type: 'application/pdf' })
  await user.upload(screen.getByLabelText('Choose a file: IBAN certificate from the new bank'), letter)
  expect(screen.getByText('my iban.pdf')).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Back' }))
  await waitFor(() => expect(window.location.hash).toBe('#services'))
  expect(await screen.findByRole('heading', { name: 'All services' })).toBeInTheDocument()

  act(() => {
    window.history.forward()
  })
  expect(await screen.findByLabelText('Name of the new bank')).toHaveValue('New Bank')
  expect(screen.getByLabelText(/New account/)).toHaveValue('AE070331234567890123456')
  expect(screen.getByText('my iban.pdf')).toBeInTheDocument()
})

it.each(['timer', 'pageshow', 'visibilitychange'])('evicts an idle IBAN and attachment on %s', async (event) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const now = Date.now()
  window.history.replaceState(null, '', '/#ask/salary_transfer')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(ME, { headers: {
    'X-Portal-Page': 'idle-page', 'X-Portal-Seconds-Left': '1800',
  } })))
  vi.spyOn(portal, 'services').mockResolvedValue([TRANSFER])
  try {
    await act(async () => { render(<PortalApp />) })
    const iban = screen.getByLabelText(/New account/)
    fireEvent.change(iban, { target: { value: 'AE070331234567890123456' } })
    const file = new File(['image'], 'bank.jpg', { type: 'image/jpeg' })
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Choose a file: IBAN certificate from the new bank'), {
        target: { files: [file] },
      })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(29 * 60_000) })
    expect(iban).toHaveValue('AE070331234567890123456')
    expect(activeUrls.size).toBe(1)
    if (event === 'timer') await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    else {
      vi.setSystemTime(now + 31 * 60_000)
      fireEvent(event === 'pageshow' ? window : document, new Event(event))
    }
    expect(screen.queryByDisplayValue('AE070331234567890123456')).toBeNull()
    expect(activeUrls.size).toBe(0)
    expect(screen.getByLabelText('Your employee number')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent(/fill it in again/)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('shows a retained attachment preview again after it is hidden and shown', async () => {
  const user = userEvent.setup()
  window.location.hash = 'ask/salary_transfer'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([TRANSFER])
  render(<PortalApp />)
  await user.upload(
    await screen.findByLabelText('Choose a file: Clearance letter from the old bank'),
    new File(['jpeg'], 'clearance.jpg', { type: 'image/jpeg' }),
  )
  const before = await screen.findByRole('img', { name: 'Your photo' })
  expect(activeUrls.has(before.getAttribute('src') ?? '')).toBe(true)

  const missing = screen.getByRole('checkbox', { name: /I do not have one/ })
  await user.click(missing)
  await waitFor(() => expect(screen.queryByRole('img', { name: 'Your photo' })).not.toBeInTheDocument())
  await user.click(missing)
  const after = await screen.findByRole('img', { name: 'Your photo' })
  expect(activeUrls.has(after.getAttribute('src') ?? '')).toBe(true)
})

it('ignores a slow picture that finishes after a newer file is chosen', async () => {
  const user = userEvent.setup()
  window.location.hash = 'ask/salary_transfer'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([TRANSFER])
  const ask = vi.spyOn(portal, 'ask').mockResolvedValue(SENT_REQUEST)
  let finish!: (blob: Blob) => void
  vi.mocked(shrinkPhoto).mockImplementationOnce(
    () => new Promise<Blob>((resolve) => {
      finish = resolve
    }),
  )
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('Name of the new bank'), 'New Bank')
  await user.type(screen.getByLabelText(/New account/), '070331234567890123456')
  const input = screen.getByLabelText('Choose a file: IBAN certificate from the new bank')
  await user.upload(input, new File(['jpeg'], 'photo.jpg', { type: 'image/jpeg' }))
  const letter = new File(['%PDF-'], 'letter.pdf', { type: 'application/pdf' })
  await user.upload(input, letter)
  expect(screen.getByText('letter.pdf')).toBeInTheDocument()
  await user.click(screen.getByRole('checkbox', { name: /I do not have one/ }))
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(send).toBeEnabled()

  await act(async () => {
    finish(new File(['small jpeg'], 'photo.jpg', { type: 'image/jpeg' }))
    await Promise.resolve()
  })
  expect(screen.getByText('letter.pdf')).toBeInTheDocument()
  expect(screen.queryByRole('img', { name: 'Your photo' })).not.toBeInTheDocument()

  await user.click(send)
  expect(await screen.findByRole('heading', { name: 'Sent to the office' })).toBeInTheDocument()
  expect(ask).toHaveBeenCalledWith(
    'salary_transfer',
    { bank_name: 'New Bank', iban: 'AE070331234567890123456' },
    [['iban_letter', letter]],
    ['old_bank_clearance'],
  )
})

it('does not send while the latest picture is still being prepared', async () => {
  const user = userEvent.setup()
  window.location.hash = 'ask/salary_transfer'
  const optionalClearance: Service = {
    ...TRANSFER,
    papers: [TRANSFER.papers[0], { ...TRANSFER.papers[1], required: false }],
  }
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([optionalClearance])
  const ask = vi.spyOn(portal, 'ask').mockResolvedValue(SENT_REQUEST)
  let finish!: (blob: Blob) => void
  vi.mocked(shrinkPhoto).mockImplementationOnce(
    () => new Promise<Blob>((resolve) => {
      finish = resolve
    }),
  )
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('Name of the new bank'), 'New Bank')
  await user.type(screen.getByLabelText(/New account/), '070331234567890123456')
  const letter = new File(['%PDF-'], 'my iban.pdf', { type: 'application/pdf' })
  await user.upload(screen.getByLabelText('Choose a file: IBAN certificate from the new bank'), letter)
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(send).toBeEnabled()
  await user.upload(
    screen.getByLabelText('Choose a file: Clearance letter from the old bank'),
    new File(['jpeg'], 'clearance.jpg', { type: 'image/jpeg' }),
  )
  expect(send).toBeDisabled()
  await user.click(send)
  expect(ask).not.toHaveBeenCalled()

  const small = new File(['small jpeg'], 'clearance.jpg', { type: 'image/jpeg' })
  await act(async () => {
    finish(small)
    await Promise.resolve()
  })
  const preview = await screen.findByRole('img', { name: 'Your photo' })
  expect(activeUrls.has(preview.getAttribute('src') ?? '')).toBe(true)
  expect(screen.getByRole('button', { name: 'Send to the office' })).toBeEnabled()
  await user.click(screen.getByRole('button', { name: 'Send to the office' }))
  await screen.findByRole('heading', { name: 'Sent to the office' })
  expect(ask).toHaveBeenCalledWith(
    'salary_transfer',
    { bank_name: 'New Bank', iban: 'AE070331234567890123456' },
    [
      ['iban_letter', letter],
      ['old_bank_clearance', small],
    ],
    [],
  )
})

it('does not close a newer form when an earlier request finishes sending', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, mobile_hint: null })
  vi.spyOn(portal, 'services').mockResolvedValue([LETTER])
  let finish!: (request: MyRequest) => void
  const sending = vi.spyOn(portal, 'askMobile').mockReturnValue(
    new Promise<MyRequest>((resolve) => {
      finish = resolve
    }),
  )
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  await user.type(await screen.findByLabelText('My new mobile number'), '0501234567')
  await user.click(screen.getByRole('button', { name: 'Send to the office' }))
  expect(sending).toHaveBeenCalledWith('0501234567')

  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(await screen.findByRole('button', { name: 'Ask for a certificate or a card' }))
  const note = await screen.findByLabelText('What do you want to tell the office?')
  await user.type(note, 'Keep this draft')
  await act(async () => {
    finish({ id: 1, kind: 'mobile', status: 'pending', created_at: '2026-12-31T08:00:00' })
    await Promise.resolve()
  })
  expect(screen.queryByRole('heading', { name: 'Sent to the office' })).not.toBeInTheDocument()
  expect(screen.getByLabelText('What do you want to tell the office?')).toHaveValue('Keep this draft')

  // The confirmed mobile draft is gone, while the unfinished letter is still there.
  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  expect(await screen.findByLabelText('My new mobile number')).toHaveValue('')
  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(await screen.findByRole('button', { name: 'Ask for a certificate or a card' }))
  expect(await screen.findByLabelText('What do you want to tell the office?')).toHaveValue('Keep this draft')
})

it('does not clear a newer draft of the same form when an older submission finishes', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, mobile_hint: null })
  let finish!: (request: MyRequest) => void
  vi.spyOn(portal, 'askMobile').mockReturnValue(
    new Promise<MyRequest>((resolve) => {
      finish = resolve
    }),
  )
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  await user.type(await screen.findByLabelText('My new mobile number'), '0501234567')
  await user.click(screen.getByRole('button', { name: 'Send to the office' }))
  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  const input = await screen.findByLabelText('My new mobile number')
  expect(input).toHaveValue('0501234567')
  await user.clear(input)
  await user.type(input, '0509999999')

  await act(async () => {
    finish({ id: 1, kind: 'mobile', status: 'pending', created_at: '2026-12-31T08:00:00' })
    await Promise.resolve()
  })
  expect(screen.getByLabelText('My new mobile number')).toHaveValue('0509999999')
  expect(
    await screen.findByText('The office received your earlier answers. Your changes have not been sent.'),
  ).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  expect(await screen.findByLabelText('My new mobile number')).toHaveValue('0509999999')
})

it('confirms a reopened submission without reporting sent work as unsent', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, mobile_hint: null })
  const receipt = { id: 1, kind: 'mobile', status: 'pending' as const, created_at: '2026-12-31T08:00:00' }
  let finish!: () => void
  vi.spyOn(portal, 'askMobile')
    .mockReturnValueOnce(new Promise<MyRequest>((resolve) => { finish = () => resolve(receipt) }))
    .mockResolvedValue({ ...receipt, id: 2 })
  render(<PortalApp />)
  const open = async () => {
    await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
    return screen.findByLabelText('My new mobile number')
  }
  await user.type(await open(), '0501234567')
  await user.click(screen.getByRole('button', { name: 'Send to the office' }))
  await user.click(screen.getByRole('button', { name: 'Back' }))
  expect(await open()).toHaveValue('0501234567')
  await act(async () => { finish() })
  await screen.findByRole('heading', { name: 'Sent to the office' })
  await user.click(screen.getByRole('button', { name: 'Back to my page' }))
  expect(await open()).toHaveValue('')
  expect(screen.queryByText(/changes have not been sent/)).toBeNull()
})

it('keeps the send pending and its failure visible after Back', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, mobile_hint: null })
  let refuse!: (reason: unknown) => void
  const ask = vi.spyOn(portal, 'askMobile').mockReturnValue(
    new Promise<MyRequest>((_, reject) => { refuse = reject }),
  )
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  await user.type(await screen.findByLabelText('My new mobile number'), '0501234567')
  await user.click(screen.getByRole('button', { name: 'Send to the office' }))
  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  expect(await screen.findByLabelText('My new mobile number')).toHaveValue('0501234567')
  expect(screen.getByRole('button', { name: 'Please wait…' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  await act(async () => { refuse(new PortalError(503, 'PORTAL_UNAVAILABLE')) })
  expect(await screen.findByRole('alert')).toHaveTextContent(STRINGS.en.errors['PORTAL_UNAVAILABLE'])
  expect(screen.getByRole('button', { name: 'Send to the office' })).toBeEnabled()
  expect(ask).toHaveBeenCalledTimes(1)
})

it('keeps newer edits visible and says the earlier answers were received', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, mobile_hint: null })
  let finish!: (request: MyRequest) => void
  const sending = vi.spyOn(portal, 'askMobile').mockReturnValue(
    new Promise<MyRequest>((resolve) => {
      finish = resolve
    }),
  )
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  const input = await screen.findByLabelText('My new mobile number')
  await user.type(input, '0501234567')
  await user.click(screen.getByRole('button', { name: 'Send to the office' }))
  expect(sending).toHaveBeenCalledWith('0501234567')
  await user.clear(input)
  await user.type(input, '0509999999')

  await act(async () => {
    finish({ id: 1, kind: 'mobile', status: 'pending', created_at: '2026-12-31T08:00:00' })
    await Promise.resolve()
  })
  expect(screen.queryByRole('heading', { name: 'Sent to the office' })).not.toBeInTheDocument()
  expect(screen.getByLabelText('My new mobile number')).toHaveValue('0509999999')
  expect(
    await screen.findByText('The office received your earlier answers. Your changes have not been sent.'),
  ).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  expect(await screen.findByLabelText('My new mobile number')).toHaveValue('0509999999')
  expect(
    screen.getByText('The office received your earlier answers. Your changes have not been sent.'),
  ).toBeInTheDocument()
})

it('keeps a paper picture selected while it is processing across Back and Forward', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([TRANSFER])
  const ask = vi.spyOn(portal, 'ask').mockResolvedValue(SENT_REQUEST)
  let finish!: (blob: Blob) => void
  vi.mocked(shrinkPhoto).mockImplementationOnce(
    () => new Promise<Blob>((resolve) => {
      finish = resolve
    }),
  )
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'All services' }))
  await user.click(await screen.findByRole('button', { name: /Move my salary to another bank/ }))
  await user.type(await screen.findByLabelText('Name of the new bank'), 'New Bank')
  await user.type(screen.getByLabelText(/New account/), '070331234567890123456')
  await user.upload(
    screen.getByLabelText('Choose a file: IBAN certificate from the new bank'),
    new File(['jpeg'], 'letter.jpg', { type: 'image/jpeg' }),
  )
  expect(await screen.findByRole('img', { name: 'Your photo' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Send to the office' })).toBeDisabled()

  await user.click(screen.getByRole('button', { name: 'Back' }))
  await waitFor(() => expect(window.location.hash).toBe('#services'))
  act(() => {
    window.history.forward()
  })
  expect(await screen.findByLabelText('Name of the new bank')).toHaveValue('New Bank')
  expect(await screen.findByRole('img', { name: 'Your photo' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Send to the office' })).toBeDisabled()

  const resized = new File(['small jpeg'], 'letter.jpg', { type: 'image/jpeg' })
  await act(async () => {
    finish(resized)
    await Promise.resolve()
  })
  await user.click(screen.getByRole('checkbox', { name: /I do not have one/ }))
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(send).toBeEnabled()
  await user.click(send)
  expect(await screen.findByRole('heading', { name: 'Sent to the office' })).toBeInTheDocument()
  expect(ask).toHaveBeenCalledWith(
    'salary_transfer',
    { bank_name: 'New Bank', iban: 'AE070331234567890123456' },
    [['iban_letter', resized]],
    ['old_bank_clearance'],
  )
})

it('keeps a new photo while it is processing across Back and Forward', async () => {
  const user = userEvent.setup()
  window.location.hash = 'photo'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  const ask = vi.spyOn(portal, 'askPhoto').mockResolvedValue(SENT_REQUEST)
  let finish!: (blob: Blob) => void
  vi.mocked(shrinkPhoto).mockImplementationOnce(
    () => new Promise<Blob>((resolve) => {
      finish = resolve
    }),
  )
  render(<PortalApp />)
  await user.upload(
    await screen.findByLabelText('Choose a picture: My photo'),
    new File(['jpeg'], 'me.jpg', { type: 'image/jpeg' }),
  )
  expect(await screen.findByRole('img', { name: 'Your photo' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Send to the office' })).toBeDisabled()

  await user.click(screen.getByRole('button', { name: 'Back' }))
  await waitFor(() => expect(window.location.hash).toBe(''))
  act(() => {
    window.history.forward()
  })
  expect(await screen.findByRole('img', { name: 'Your photo' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Send to the office' })).toBeDisabled()

  const resized = new File(['small jpeg'], 'me.jpg', { type: 'image/jpeg' })
  await act(async () => {
    finish(resized)
    await Promise.resolve()
  })
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(send).toBeEnabled()
  await user.click(send)
  expect(await screen.findByRole('heading', { name: 'Sent to the office' })).toBeInTheDocument()
  expect(ask).toHaveBeenCalledWith(resized)
})

it('keeps a document picture while it is processing across Back and Forward', async () => {
  const user = userEvent.setup()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-12-31T12:00:00Z'))
  window.location.hash = 'document/passport'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  const sendDocument = vi.spyOn(portal, 'sendDocument').mockResolvedValue(SENT_REQUEST)
  let finish!: (blob: Blob) => void
  vi.mocked(shrinkPhoto).mockImplementationOnce(
    () => new Promise<Blob>((resolve) => {
      finish = resolve
    }),
  )
  render(<PortalApp />)
  await user.upload(
    await screen.findByLabelText('Choose a file: Passport'),
    new File(['jpeg'], 'passport.jpg', { type: 'image/jpeg' }),
  )
  fireEvent.change(screen.getByLabelText('2. Expiry date written on it'), { target: { value: '2028-01-01' } })
  await user.type(screen.getByLabelText('3. The new passport number'), 'A1234567')
  expect(await screen.findByRole('img', { name: 'Your photo' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Send to the office' })).toBeDisabled()

  await user.click(screen.getByRole('button', { name: 'Back' }))
  await waitFor(() => expect(window.location.hash).toBe(''))
  act(() => {
    window.history.forward()
  })
  expect(await screen.findByLabelText('2. Expiry date written on it')).toHaveValue('2028-01-01')
  expect(screen.getByLabelText('3. The new passport number')).toHaveValue('A1234567')
  expect(await screen.findByRole('img', { name: 'Your photo' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Send to the office' })).toBeDisabled()

  const resized = new File(['small jpeg'], 'passport.jpg', { type: 'image/jpeg' })
  await act(async () => {
    finish(resized)
    await Promise.resolve()
  })
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(send).toBeEnabled()
  await user.click(send)
  expect(await screen.findByRole('heading', { name: 'Sent to the office' })).toBeInTheDocument()
  expect(sendDocument).toHaveBeenCalledWith('passport', '2028-01-01', 'A1234567', resized)
})

it('keeps a decimal amount as entered, shows the whole-number hint, and does not send it', async () => {
  const user = userEvent.setup()
  window.location.hash = 'ask/salary_advance'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([ADVANCE])
  const ask = vi.spyOn(portal, 'ask').mockResolvedValue(SENT_REQUEST)
  render(<PortalApp />)
  const amount = await screen.findByLabelText('How much, in dirhams?')
  await user.type(amount, '1500.50')
  await user.type(screen.getByLabelText('What is it for?'), 'Travel')
  expect(amount).toHaveValue('1500.50')
  expect(amount).toHaveAttribute('aria-invalid', 'true')
  expect(amount).toHaveAccessibleDescription(STRINGS.en.wholeNumber)
  expect(screen.getByText(STRINGS.en.wholeNumber)).toBeVisible()
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(send).toBeDisabled()
  await user.click(send)
  expect(ask).not.toHaveBeenCalled()
})

it('keeps a negative or zero amount and does not send it', async () => {
  const user = userEvent.setup()
  window.location.hash = 'ask/salary_advance'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([ADVANCE])
  const ask = vi.spyOn(portal, 'ask').mockResolvedValue(SENT_REQUEST)
  render(<PortalApp />)
  const amount = await screen.findByLabelText('How much, in dirhams?')
  await user.type(amount, '-1500')
  await user.type(screen.getByLabelText('What is it for?'), 'Travel')
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(amount).toHaveValue('-1500')
  expect(send).toBeDisabled()
  await user.clear(amount)
  await user.type(amount, '0')
  expect(amount).toHaveValue('0')
  expect(amount).toHaveAttribute('aria-invalid', 'true')
  expect(send).toBeDisabled()
  await user.click(send)
  expect(ask).not.toHaveBeenCalled()
})

it('keeps an amount longer than seven digits instead of truncating it and does not send it', async () => {
  const user = userEvent.setup()
  window.location.hash = 'ask/salary_advance'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([ADVANCE])
  const ask = vi.spyOn(portal, 'ask').mockResolvedValue(SENT_REQUEST)
  render(<PortalApp />)
  const amount = await screen.findByLabelText('How much, in dirhams?')
  await user.type(amount, '12345678')
  await user.type(screen.getByLabelText('What is it for?'), 'Travel')
  expect(amount).toHaveValue('12345678')
  expect(amount).toHaveAttribute('aria-invalid', 'true')
  expect(screen.getByRole('button', { name: 'Send to the office' })).toBeDisabled()
  expect(ask).not.toHaveBeenCalled()
})

it('writes Arabic digits as Latin and sends a valid whole amount', async () => {
  const user = userEvent.setup()
  window.location.hash = 'ask/salary_advance'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([ADVANCE])
  const ask = vi.spyOn(portal, 'ask').mockResolvedValue(SENT_REQUEST)
  render(<PortalApp />)
  const amount = await screen.findByLabelText('How much, in dirhams?')
  await user.type(amount, '١٥٠٠')
  await user.type(screen.getByLabelText('What is it for?'), 'Travel')
  expect(amount).toHaveValue('1500')
  expect(amount).not.toHaveAttribute('aria-invalid')
  expect(amount).toHaveAccessibleDescription(STRINGS.en.wholeNumber)
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(send).toBeEnabled()
  await user.click(send)
  expect(await screen.findByRole('heading', { name: 'Sent to the office' })).toBeInTheDocument()
  expect(ask).toHaveBeenCalledWith('salary_advance', { requested_amount: '1500', advance_purpose: 'Travel' }, [], [])
})

it('keeps the draft when the office could not save the request', async () => {
  const user = userEvent.setup()
  window.location.hash = 'ask/letter'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([LETTER])
  vi.spyOn(portal, 'ask').mockRejectedValue(new PortalError(500, 'INTERNAL_ERROR'))
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('What do you want to tell the office?'), 'Still unsent')
  await user.click(screen.getByRole('button', { name: 'Send to the office' }))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(await screen.findByRole('button', { name: 'Ask for a certificate or a card' }))
  expect(await screen.findByLabelText('What do you want to tell the office?')).toHaveValue('Still unsent')
})

it('does not send a document whose expiry is before tomorrow in Dubai', async () => {
  const user = userEvent.setup()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-31T10:00:00+04:00'))
  window.location.hash = 'document/passport'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  const sendDocument = vi.spyOn(portal, 'sendDocument').mockResolvedValue(SENT_REQUEST)
  render(<PortalApp />)
  const paper = new File(['%PDF-'], 'passport.pdf', { type: 'application/pdf' })
  await user.upload(await screen.findByLabelText('Choose a file: Passport'), paper)
  await user.type(screen.getByLabelText('3. The new passport number'), 'A1234567')
  const expiry = screen.getByLabelText('2. Expiry date written on it')
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(expiry).toHaveAttribute('min', '2027-01-01')

  fireEvent.change(expiry, { target: { value: '2026-12-30' } })
  expect(send).toBeDisabled()
  await user.click(send)
  expect(sendDocument).not.toHaveBeenCalled()
  fireEvent.change(expiry, { target: { value: '2026-12-31' } })
  expect(send).toBeDisabled()
  await user.click(send)
  expect(sendDocument).not.toHaveBeenCalled()

  fireEvent.change(expiry, { target: { value: '2027-01-01' } })
  expect(send).toBeEnabled()
  await user.click(send)
  expect(await screen.findByRole('heading', { name: 'Sent to the office' })).toBeInTheDocument()
  expect(sendDocument).toHaveBeenCalledWith('passport', '2027-01-01', 'A1234567', paper)
})

it('blocks a send when the expiry becomes too soon after midnight', async () => {
  const user = userEvent.setup()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-31T23:59:00+04:00'))
  window.location.hash = 'document/passport'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  const sendDocument = vi.spyOn(portal, 'sendDocument').mockResolvedValue(SENT_REQUEST)
  render(<PortalApp />)
  await user.upload(
    await screen.findByLabelText('Choose a file: Passport'),
    new File(['%PDF-'], 'passport.pdf', { type: 'application/pdf' }),
  )
  await user.type(screen.getByLabelText('3. The new passport number'), 'A1234567')
  fireEvent.change(screen.getByLabelText('2. Expiry date written on it'), { target: { value: '2027-01-01' } })
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(send).toBeEnabled()

  vi.setSystemTime(new Date('2027-01-01T00:00:01+04:00'))
  await user.click(send)
  expect(sendDocument).not.toHaveBeenCalled()
  expect(screen.queryByRole('heading', { name: 'Sent to the office' })).not.toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Your new Passport' })).toBeInTheDocument()
  expect(await screen.findByRole('alert')).toHaveTextContent(STRINGS.en.errors['PORTAL_EXPIRY'])
  expect(screen.getByRole('button', { name: 'Send to the office' })).toBeDisabled()
})

it('allows an expiry date that is already tomorrow in Dubai, even where the phone is a day ahead', async () => {
  const previousZone = process.env.TZ
  process.env.TZ = 'Pacific/Kiritimati'
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-01-02T10:30:00Z'))
  try {
    window.location.hash = 'document/passport'
    vi.spyOn(portal, 'me').mockResolvedValue(ME)
    render(<PortalApp />)
    const expiry = await screen.findByLabelText('2. Expiry date written on it')
    expect(expiry).toHaveAttribute('min', '2027-01-03')
  } finally {
    if (previousZone === undefined) delete process.env.TZ
    else process.env.TZ = previousZone
  }
})
