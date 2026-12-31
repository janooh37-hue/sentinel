import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError, type BookSigningClosingRead } from '@/lib/api'
import { createQueryCache } from '@/lib/deviceCache'
import i18n from '@/lib/i18n'
import { SigningClosingNotice } from './SigningClosingNotice'
import { useSigningClosing } from './useSigningClosing'

const read = vi.spyOn(api, 'getSigningClosing')
const known = { requires_confirmation: false, closing_digest: null, closing_lines: [] }

function Harness(): React.JSX.Element {
  const closing = useSigningClosing(4, 9, true, true)
  return <><SigningClosingNotice closing={closing} /><button disabled={!closing.ready}>Sign</button></>
}

function show(closing: BookSigningClosingRead): void {
  read.mockResolvedValue(closing)
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Harness />
    </QueryClientProvider>,
  )
}

describe('SigningClosingNotice', () => {
  beforeEach(() => { read.mockReset() })

  it('shows the name and title the signed copy will print', async () => {
    show({ ...known, action: 'replace', written_name: 'Absent Manager', name: 'Acting Signer', title: 'Branch Manager' })
    const notice = screen.getByRole('status')
    await waitFor(() => expect(notice).toHaveTextContent('Absent Manager'))
    expect(notice).toHaveTextContent('Acting Signer')
    expect(notice).toHaveTextContent('Branch Manager')
    expect(read).toHaveBeenCalledWith(4, 9)
    expect(screen.getByRole('button', { name: 'Sign' })).toBeEnabled()
  })

  it.each(['en', 'ar'])('announces the original lines check separately from a replacement in %s', async (lang) => {
    await i18n.changeLanguage(lang)
    try {
      show({
        action: 'replace', written_name: 'Absent Manager', name: 'Acting Signer', title: 'Branch Manager',
        requires_confirmation: true, closing_lines: ['Absent Manager', 'Older title'], closing_digest: 'd'.repeat(64),
      })
      const check = await screen.findByRole('checkbox', { name: i18n.t('books.approval.closingConfirmReplacement') })
      expect(screen.getByRole('status')).toHaveTextContent(i18n.t('books.approval.closingReview'))
      expect(check).not.toBeChecked()
      expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled()
      fireEvent.click(check)
      expect(screen.getByRole('button', { name: 'Sign' })).toBeEnabled()
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it.each(['unclear', 'unlisted'] as const)('warns before signing when the closing is %s', async (action) => {
    show({ ...known, action, written_name: 'Someone Else', name: '', title: '' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Someone Else')
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled()
  })

  it('says the name is missing when the paper ends with nobody', async () => {
    show({ ...known, action: 'unclear', written_name: '', name: '', title: '' })
    expect(await screen.findByRole('alert')).toHaveTextContent("doesn't end with your name")
  })

  it('drops the names once the server refuses the check', async () => {
    const client = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
    read.mockResolvedValue({ ...known, action: 'replace', written_name: 'Absent Manager', name: 'Acting Signer', title: '' })
    render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>)
    expect(await screen.findByText('Acting Signer')).toBeInTheDocument()

    read.mockRejectedValue(new ApiError(404, 'BOOK_NOT_FOUND', 'gone', {}))
    await client.refetchQueries({ queryKey: ['books', 'signing-closing', 4, 9] })
    await waitFor(() => expect(screen.queryByText(/Acting Signer|Absent Manager/)).toBeNull())
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled()
  })

  it('says nothing when the paper already names the signer', async () => {
    show({ ...known, action: 'keep', written_name: '', name: '', title: '' })
    await waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says so when the check fails instead of looking like no change', async () => {
    read.mockRejectedValue(new Error('offline'))
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Harness />
      </QueryClientProvider>,
    )
    const alert = await screen.findByRole('alert')
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled()

    read.mockResolvedValue({ ...known, action: 'keep', written_name: '', name: '', title: '' })
    fireEvent.click(within(alert).getByRole('button'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign' })).toBeEnabled())
  })
})
