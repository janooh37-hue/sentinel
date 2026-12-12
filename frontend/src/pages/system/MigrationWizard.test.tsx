import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { api, type MigrationResult } from '@/lib/api'
import i18n from '@/lib/i18n'
import { MigrationGate, MigrationWizard } from './MigrationWizard'

const session = vi.hoisted(() => ({ allowed: false, scoped_role: null as string | null }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ status: 'authed', user: session }) }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => session.allowed && cap === 'system.admin' }),
}))

afterEach(() => { vi.restoreAllMocks() })

it.each([[false, null], [true, 'fleet_reporter'], [true, 'inmate_reporter']] as const)(
  'hides even cached startup data when allowed=%s and scoped=%s', (allowed, scoped_role) => {
    Object.assign(session, { allowed, scoped_role })
    const status = vi.spyOn(api, 'getMigrationStatus')
    const client = new QueryClient()
    client.setQueryData(['migration-status'], { has_data: false, v3_data_dir_detected: 'private' })
    render(<QueryClientProvider client={client}><MigrationGate>Workspace</MigrationGate></QueryClientProvider>)
    expect(screen.getByText('Workspace')).toBeVisible()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(status).not.toHaveBeenCalled()
  },
)

it('keeps the scanned source fixed and ignores Escape while scanning and importing', async () => {
  let finishScan!: (result: MigrationResult) => void
  let finishImport!: (result: MigrationResult) => void
  const migrate = vi.spyOn(api, 'migrateV3')
    .mockReturnValueOnce(new Promise((resolve) => { finishScan = resolve }))
    .mockReturnValueOnce(new Promise((resolve) => { finishImport = resolve }))
  const close = vi.fn()
  const user = userEvent.setup()
  render(<MigrationWizard detectedDir="source" onClose={close} />)
  await user.click(screen.getByRole('button', { name: i18n.t('migration.buttons.next') }))
  await user.click(screen.getByRole('button', { name: i18n.t('migration.pickPath.scan') }))
  expect(screen.getByRole('textbox')).toBeDisabled()
  await user.keyboard('{Escape}')
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  const result = { dry_run: true, employees: 2, books: 1, leaves: 0, violations: 0, vault_files: 0, backup_path: null }
  finishScan(result)
  expect(await screen.findByText('source')).toBeVisible()
  await user.click(screen.getByRole('button', { name: i18n.t('migration.buttons.proceed') }))
  expect(migrate).toHaveBeenLastCalledWith({ v3_data_dir: 'source', dry_run: false })
  await user.keyboard('{Escape}')
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  expect(close).not.toHaveBeenCalled()
  finishImport({ ...result, dry_run: false, backup_path: 'source-backup' })
  expect(await screen.findByText('source-backup')).toBeVisible()
  await user.keyboard('{Escape}')
  expect(close).toHaveBeenCalledOnce()
})
