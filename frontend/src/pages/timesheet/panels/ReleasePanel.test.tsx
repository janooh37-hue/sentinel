import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { ReleasePanel, type ReleasePanelProps } from './ReleasePanel'

function renderRelease(overrides: Partial<ReleasePanelProps> = {}) {
  const onDownloadAnyway = vi.fn()
  render(
    <ReleasePanel
      year={2026}
      month={7}
      closed={false}
      closedAt={null}
      closedBy={null}
      blocking={[{ employee_id: '', kind: 'stat_overflow', detail: '', count: 5 }]}
      canEdit
      onDownloadAttendance={vi.fn()}
      onDownloadStatistics={vi.fn()}
      onDownloadAnyway={onDownloadAnyway}
      onClose={vi.fn()}
      onReopen={vi.fn()}
      {...overrides}
    />,
  )
  return onDownloadAnyway
}

const draftName = 'Download anyway'

describe('ReleasePanel draft download', () => {
  it('keeps the normal downloads blocked and opens a draft offer', async () => {
    const user = userEvent.setup()
    const onDownloadAnyway = renderRelease()

    expect(screen.getByRole('button', { name: /download attendance/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /download client statistics/i })).toBeDisabled()
    expect(screen.getByText(/fix before download/i)).toBeInTheDocument()
    const trigger = screen.getByRole('button', { name: draftName })
    await user.click(trigger)

    expect(onDownloadAnyway).toHaveBeenCalledExactlyOnceWith(trigger)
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
