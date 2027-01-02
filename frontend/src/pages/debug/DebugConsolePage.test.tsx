import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { debugApi } from '@/lib/api'
import { copyToClipboard } from '@/lib/clipboard'
import i18n from '@/lib/i18n'
import { DebugConsolePage } from './DebugConsolePage'

vi.mock('@/lib/clipboard', () => ({ copyToClipboard: vi.fn().mockResolvedValue(true) }))
afterEach(() => { vi.restoreAllMocks() })

it('requires a fresh review after redaction and separates copying from a live diagnosis', async () => {
  vi.spyOn(debugApi, 'overview').mockReturnValue(new Promise(() => {}))
  vi.spyOn(debugApi, 'issues').mockResolvedValue([{
    id: 'issue', source: 'app', level: 'ERROR', logger: 'test', title: 'Sample error', count: 1,
    first_seen: null, last_seen: null, sample: { ts: null, level: 'ERROR', logger: 'test', msg: 'Example', at: 'src/pages/Example.tsx:12' },
  }])
  vi.spyOn(debugApi, 'ai').mockResolvedValue({ engines: ['codex'], runs_as: null })
  vi.spyOn(debugApi, 'prompt').mockResolvedValue({ prompt: 'Private details' })
  const diagnose = vi.spyOn(debugApi, 'diagnose').mockReturnValue(new Promise(() => {}))
  const user = userEvent.setup()
  render(<QueryClientProvider client={new QueryClient()}><DebugConsolePage /></QueryClientProvider>)
  await user.click(screen.getByRole('tab', { name: new RegExp(i18n.t('debug.tabs.issues')) }))
  await user.click(await screen.findByText('Sample error'))
  expect(screen.getByText('src/pages/Example.tsx:12')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: i18n.t('debug.ai.copy') }))
  const text = await screen.findByDisplayValue('Private details')
  const copy = within(screen.getByRole('dialog')).getByRole('button', { name: i18n.t('debug.copy') })
  expect(copy).toBeDisabled()
  await user.click(screen.getByRole('checkbox'))
  fireEvent.change(text, { target: { value: 'Redacted' } })
  expect(copy).toBeDisabled()
  expect(copyToClipboard).not.toHaveBeenCalled()
  await user.click(screen.getByRole('checkbox'))
  await user.click(copy)
  expect(copyToClipboard).toHaveBeenCalledWith('Redacted')
  await user.click(screen.getByRole('button', { name: i18n.t('debug.ai.ask') }))
  expect(await screen.findByDisplayValue('Private details')).toHaveAttribute('readonly')
  const run = screen.getByRole('button', { name: i18n.t('debug.review.run', { engine: 'codex' }) })
  expect(run).toBeDisabled()
  expect(diagnose).not.toHaveBeenCalled()
  await user.click(screen.getByRole('checkbox'))
  await user.click(run)
  expect(diagnose).toHaveBeenCalledWith({ issue_id: 'issue', engine: 'codex' })
})
