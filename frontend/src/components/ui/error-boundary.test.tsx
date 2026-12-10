// frontend/src/components/ui/error-boundary.test.tsx
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ErrorBoundary } from './error-boundary'
import { api } from '../../lib/api'
import type { ComponentProps } from 'react'
import type * as FeedbackDialogModule from '@/components/feedback/FeedbackDialog'
import { ERROR_MESSAGE_MAX, feedbackApi, type FeedbackMineDetail } from '@/lib/feedback'

vi.mock('@/lib/i18n', () => ({
  default: { t: (k: string) => k },
}))
const reportForm = vi.hoisted(() => ({ broken: false }))
vi.mock('@/components/feedback/FeedbackDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof FeedbackDialogModule>()
  return {
    FeedbackDialog: (props: ComponentProps<typeof actual.FeedbackDialog>) => {
      if (reportForm.broken) throw new Error('report form broke')
      return <actual.FeedbackDialog {...props} />
    },
  }
})

function Bomb(): never {
  throw new Error('kaboom from test')
}

describe('ErrorBoundary', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    reportForm.broken = false
    vi.spyOn(api, 'postCrashReport').mockResolvedValue(undefined as never)
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('renders children when nothing throws', () => {
    render(
      <ErrorBoundary>
        <p>all good</p>
      </ErrorBoundary>,
    )
    expect(screen.getByText('all good')).toBeInTheDocument()
  })

  it('keeps the crash screen and Reload when the Report form itself throws', async () => {
    reportForm.broken = true
    render(
      <ErrorBoundary>
        <Bomb />
      </ErrorBoundary>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'feedback.entry.reportCrash' }))

    expect(screen.getByText('errors.generic')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'errors.boundary.reload' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'feedback.entry.reportCrash' })).not.toBeInTheDocument()
  })

  it('shows the localized fallback while retaining diagnostics in the crash report', () => {
    render(
      <ErrorBoundary>
        <Bomb />
      </ErrorBoundary>,
    )
    // Raw render errors are diagnostic data, not user-facing error text.
    expect(screen.getByText('errors.generic')).toBeInTheDocument()
    expect(screen.getByText('Something went wrong')).toBeInTheDocument()
    expect(screen.queryByText('kaboom from test')).not.toBeInTheDocument()
    // action buttons
    expect(screen.getByText('errors.boundary.copyDiagnostic')).toBeInTheDocument()
    expect(screen.getByText('errors.boundary.reload')).toBeInTheDocument()
    // crash report fired
    expect(api.postCrashReport).toHaveBeenCalledOnce()
    expect(api.postCrashReport).toHaveBeenCalledWith(expect.objectContaining({ message: 'kaboom from test' }))
  })
})

describe('ErrorBoundary: Report this problem', () => {
  const LONG = `${'x'.repeat(ERROR_MESSAGE_MAX)}tail beyond the limit`
  function LongBomb(): never {
    throw new Error(`  ${LONG}`)
  }

  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(api, 'postCrashReport').mockResolvedValue({ report_id: '20261210T101010Z', path: 'crash.zip' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('opens the form as a Problem prefilled with the crash report id and the truncated error message', async () => {
    const create = vi.spyOn(feedbackApi, 'create').mockResolvedValue({ id: 9, ref: 'FB-0009' } as FeedbackMineDetail)
    render(
      <ErrorBoundary>
        <LongBomb />
      </ErrorBoundary>,
    )

    await userEvent.click(screen.getByRole('button', { name: 'feedback.entry.reportCrash' }))
    expect(await screen.findByRole('dialog', { name: 'Report a problem' })).toBeVisible()
    expect(screen.getByRole('radio', { name: 'Problem' })).toBeChecked()
    expect(await screen.findByText('20261210T101010Z')).toBeInTheDocument()
    expect(screen.getByText('x'.repeat(ERROR_MESSAGE_MAX))).toBeInTheDocument()

    await userEvent.type(screen.getByRole('textbox', { name: /Summary/ }), 'The page went blank')
    await userEvent.type(screen.getByRole('textbox', { name: /Description/ }), 'After saving')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'problem',
      crash_report_id: '20261210T101010Z',
      error_message: 'x'.repeat(ERROR_MESSAGE_MAX),
      route_pattern: '/',
    }))
    expect(await screen.findByText('FB-0009')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'feedback.form.open' })).toHaveAttribute('href', '/feedback/9')
    expect(screen.queryByRole('button', { name: 'feedback.entry.reportCrash' })).not.toBeInTheDocument()
  })
})
