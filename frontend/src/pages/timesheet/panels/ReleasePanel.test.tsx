import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { ReleasePanel, type ReleasePanelProps } from './ReleasePanel'

function renderRelease(overrides: Partial<ReleasePanelProps> = {}) {
  const onDownload = vi.fn()
  render(
    <ReleasePanel
      year={2026}
      month={7}
      closed={false}
      closedAt={null}
      closedBy={null}
      blocking={[{ employee_id: '', kind: 'stat_overflow', detail: '', count: 5 }]}
      canEdit
      onDownload={onDownload}
      onClose={vi.fn()}
      onReopen={vi.fn()}
      {...overrides}
    />,
  )
  return onDownload
}

const draftName = 'Download anyway'

describe('ReleasePanel draft download', () => {
  it('keeps the normal downloads blocked and downloads only a draft after confirmation', async () => {
    const user = userEvent.setup()
    const onDownload = renderRelease()

    expect(screen.getByRole('button', { name: /download attendance/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /download client statistics/i })).toBeDisabled()
    expect(screen.getByText(/fix before download/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: draftName }))

    const dialog = screen.getByRole('dialog', { name: 'Download a draft of the client statistics?' })
    expect(dialog).toHaveAccessibleDescription(
      '1 issue is still open. This file is a draft for editing in Excel. The month is not sealed.',
    )
    expect(onDownload).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Download draft' }))

    expect(onDownload).toHaveBeenCalledExactlyOnceWith('statistics', { force: true })
  })

  it('cancels without downloading', async () => {
    const user = userEvent.setup()
    const onDownload = renderRelease()

    await user.click(screen.getByRole('button', { name: draftName }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))

    expect(onDownload).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('hides the draft action when checks are clear', () => {
    renderRelease({ blocking: [] })

    expect(screen.queryByRole('button', { name: draftName })).not.toBeInTheDocument()
  })

  it('hides the draft action from read-only operators', () => {
    renderRelease({ canEdit: false })

    expect(screen.queryByRole('button', { name: draftName })).not.toBeInTheDocument()
  })

  it('hides the draft action when the month is closed', () => {
    renderRelease({ closed: true })

    expect(screen.queryByRole('button', { name: draftName })).not.toBeInTheDocument()
  })
})
