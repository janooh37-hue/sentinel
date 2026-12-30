import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import en from '@/locales/en.json'
import { SendReportDialog } from './SendReportDialog'

it('says that the managers did not load, then offers them on retry', async () => {
  vi.spyOn(api, 'getSavedSignature').mockResolvedValue('data:image/png;base64,AA')
  vi.spyOn(api, 'listApprovers').mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ id: 2, name: 'Khalid', is_default: true }] as never)
  const send = vi.spyOn(api, 'sendLeaveReport').mockResolvedValue({ book_id: 1, ref: 'R' } as never)
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <SendReportDialog open onOpenChange={vi.fn()} subject="s" scope={[]} buildBody={() => 'b'} documentIds={[]} attachments={[]} onSent={vi.fn()} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  const retry = await screen.findByRole('button', { name: en.common.retry })
  expect(screen.queryByText(en.books.approval.noApproversBody)).not.toBeInTheDocument()

  await userEvent.click(retry)
  await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('2'))
  await userEvent.click(screen.getByRole('button', { name: en.leaves.report.sendConfirm }))
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ approver_user_id: 2 })))
})
