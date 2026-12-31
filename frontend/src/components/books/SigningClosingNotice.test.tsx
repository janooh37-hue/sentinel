import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api, type BookSigningClosingRead } from '@/lib/api'
import { SigningClosingNotice } from './SigningClosingNotice'

const read = vi.spyOn(api, 'getSigningClosing')

function show(closing: BookSigningClosingRead): void {
  read.mockResolvedValue(closing)
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SigningClosingNotice bookId={4} versionId={9} />
    </QueryClientProvider>,
  )
}

describe('SigningClosingNotice', () => {
  beforeEach(() => { read.mockReset() })

  it('shows the name and title the signed copy will print', async () => {
    show({ action: 'replace', written_name: 'Absent Manager', name: 'Acting Signer', title: 'Branch Manager' })
    const notice = screen.getByRole('status')
    await waitFor(() => expect(notice).toHaveTextContent('Absent Manager'))
    expect(notice).toHaveTextContent('Acting Signer')
    expect(notice).toHaveTextContent('Branch Manager')
    expect(read).toHaveBeenCalledWith(4, 9)
  })

  it.each(['unclear', 'unlisted'] as const)('warns before signing when the closing is %s', async (action) => {
    show({ action, written_name: 'Someone Else', name: '', title: '' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Someone Else')
  })

  it('says nothing when the paper already names the signer', async () => {
    show({ action: 'keep', written_name: '', name: '', title: '' })
    await waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says so when the check fails instead of looking like no change', async () => {
    read.mockRejectedValue(new Error('offline'))
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SigningClosingNotice bookId={4} versionId={9} />
      </QueryClientProvider>,
    )
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })
})
