/**
 * MigrationWizard — v3 → v4 data import modal.
 *
 * Steps:
 *   1. Welcome
 *   2. Pick data dir (prefilled if v3_data_dir_detected is non-null)
 *   3. Preview (dry-run counts)
 *   4. Importing (real run, spinner)
 *   5. Summary (done)
 *
 * Skip: stores `gssg.migration.skipped` in localStorage so the wizard
 * doesn't re-appear this session.
 */

import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import { api, apiErrorMessage, type MigrationResult, type MigrationStatus } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useCapabilities } from '@/lib/useCapabilities'
import { DialogRoot, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { cn } from '@/lib/utils'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const MIGRATION_SKIPPED_KEY = 'gssg.migration.skipped'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Step = 'welcome' | 'pickPath' | 'preview' | 'importing' | 'summary'

// ---------------------------------------------------------------------------
// CountRow helper
// ---------------------------------------------------------------------------

function CountRow({
  label,
  value,
}: {
  label: string
  value: number
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between py-1.5 border-b border-border/40 last:border-0">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="font-mono text-sm font-semibold text-foreground">{value}</span>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Step indicator
// ---------------------------------------------------------------------------

const STEP_KEYS: Step[] = ['welcome', 'pickPath', 'preview', 'importing', 'summary']

function StepDots({ current }: { current: Step }): React.JSX.Element {
  const idx = STEP_KEYS.indexOf(current)
  return (
    <div className="flex items-center justify-center gap-1.5 pt-1">
      {STEP_KEYS.map((s, i) => (
        <span
          key={s}
          className={cn(
            'h-1.5 rounded-full transition-all',
            i === idx
              ? 'w-4 bg-primary'
              : i < idx
                ? 'w-1.5 bg-primary/40'
                : 'w-1.5 bg-border',
          )}
        />
      ))}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

interface MigrationWizardProps {
  /** Called when wizard is dismissed (skip or done). */
  onClose: () => void
  /** Pre-detected v3 data dir from the status call. */
  detectedDir: string | null
}

export function MigrationWizard({
  onClose,
  detectedDir,
}: MigrationWizardProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')

  const [step, setStep] = useState<Step>('welcome')
  const [v3Path, setV3Path] = useState(detectedDir ?? '')
  const [previewResult, setPreviewResult] = useState<MigrationResult | null>(null)
  const [finalResult, setFinalResult] = useState<MigrationResult | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [skipConfirmOpen, setSkipConfirmOpen] = useState(false)

  function handleSkip(): void {
    setSkipConfirmOpen(true)
  }

  function handleSkipConfirmed(): void {
    try {
      localStorage.setItem(MIGRATION_SKIPPED_KEY, 'true')
    } catch {
      // localStorage may be unavailable in some environments.
    }
    onClose()
  }

  async function handleDryRun(): Promise<void> {
    setErrorMsg(null)
    setBusy(true)
    try {
      const result = await api.migrateV3({ v3_data_dir: v3Path.trim(), dry_run: true })
      setPreviewResult(result)
      setStep('preview')
    } catch (err) {
      const msg = apiErrorMessage(err)
      setErrorMsg(msg)
      toast.error(t('migration.error.heading') + ': ' + msg)
    } finally {
      setBusy(false)
    }
  }

  async function handleRealRun(): Promise<void> {
    setErrorMsg(null)
    setBusy(true)
    setStep('importing')
    try {
      const result = await api.migrateV3({ v3_data_dir: v3Path.trim(), dry_run: false })
      setFinalResult(result)
      setStep('summary')
    } catch (err) {
      const msg = apiErrorMessage(err)
      setErrorMsg(msg)
      setStep('preview')
      toast.error(t('migration.error.heading') + ': ' + msg)
    } finally {
      setBusy(false)
    }
  }

  // -----------------------------------------------------------------------
  // Render helpers
  // -----------------------------------------------------------------------

  function renderWelcome(): React.JSX.Element {
    return (
      <div className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-foreground">
            {t('migration.welcome.title')}
          </h2>
          <p className="mt-2 text-sm text-muted-foreground leading-relaxed">
            {t('migration.welcome.subtitle')}
          </p>
        </div>
        <div className="flex justify-between pt-2">
          <Button variant="secondary" size="sm" onClick={handleSkip}>
            {t('migration.buttons.skip')}
          </Button>
          <Button size="sm" onClick={() => setStep('pickPath')}>
            {t('migration.buttons.next')}
          </Button>
        </div>
      </div>
    )
  }

  function renderPickPath(): React.JSX.Element {
    return (
      <div className="space-y-4">
        <div>
          <label htmlFor="v3-path-input" className="block text-xs font-medium text-foreground mb-1.5">
            {t('migration.pickPath.label')}
          </label>
          <input
            id="v3-path-input"
            type="text"
            disabled={busy}
            value={v3Path}
            onChange={(e) => setV3Path(e.target.value)}
            placeholder={t('migration.pickPath.placeholder')}
            dir="ltr"
            className="w-full rounded-md border border-border bg-surface px-3 py-2 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
        {errorMsg && (
          <p className="text-xs text-destructive">{errorMsg}</p>
        )}
        <div className="flex justify-between pt-2">
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => setStep('welcome')}>
            {t('migration.buttons.back')}
          </Button>
          <Button size="sm" disabled={!v3Path.trim() || busy} onClick={() => void handleDryRun()}>
            {busy ? t('migration.pickPath.scanning') : t('migration.pickPath.scan')}
          </Button>
        </div>
      </div>
    )
  }

  function renderPreview(): React.JSX.Element {
    const r = previewResult!
    return (
      <div className="space-y-4">
        <h2 className="text-base font-semibold text-foreground">
          {t('migration.preview.heading')}
        </h2>
        <p dir="ltr" className="break-all font-mono text-xs">{v3Path.trim()}</p>
        <div>
          <CountRow label={t('migration.counts.employees')} value={r.employees} />
          <CountRow label={t('migration.counts.leaves')} value={r.leaves} />
          <CountRow label={t('migration.counts.books')} value={r.books} />
          <CountRow label={t('migration.counts.vaultFiles')} value={r.vault_files} />
          <CountRow label={t('migration.counts.violations')} value={r.violations} />
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">{t('migration.preview.confirm')}</p>
        {errorMsg && (
          <p className="text-xs text-destructive">{errorMsg}</p>
        )}
        <div className="flex justify-between pt-2">
          <Button variant="secondary" size="sm" onClick={() => setStep('pickPath')} disabled={busy}>
            {t('migration.buttons.back')}
          </Button>
          <Button size="sm" disabled={busy} onClick={() => void handleRealRun()}>
            {busy ? t('common.loading') : t('migration.buttons.proceed')}
          </Button>
        </div>
      </div>
    )
  }

  function renderImporting(): React.JSX.Element {
    return (
      <div role="status" className="flex flex-col items-center justify-center gap-4 py-6">
        <div className="h-8 w-8 rounded-full border-2 border-primary border-t-transparent animate-spin" />
        <p className="text-sm text-muted-foreground">{t('migration.importing.status')}</p>
      </div>
    )
  }

  function renderSummary(): React.JSX.Element {
    const r = finalResult!
    const detail = t('migration.summary.detail', {
      employees: r.employees,
      leaves: r.leaves,
      books: r.books,
    })
    return (
      <div className="space-y-4">
        <h2 className="text-base font-semibold text-foreground">
          {t('migration.summary.heading')}
        </h2>
        <p className="text-sm text-muted-foreground leading-relaxed">{detail}</p>
        {r.backup_path && (
          <p className="text-sm">
            {t('migration.summary.sourceBackup')}
            <bdi dir="ltr" className="mt-1 block break-all font-mono text-xs">{r.backup_path}</bdi>
          </p>
        )}
        <div className="flex justify-end pt-2">
          <Button size="sm" onClick={onClose}>
            {t('migration.buttons.done')}
          </Button>
        </div>
      </div>
    )
  }

  // -----------------------------------------------------------------------
  // Modal shell
  // -----------------------------------------------------------------------

  return (
    <>
      <DialogRoot open>
        <DialogContent
          key={step}
          hideClose
          dir={isAr ? 'rtl' : 'ltr'}
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            event.preventDefault()
            if (busy || skipConfirmOpen) return
            if (step === 'summary') onClose()
            else handleSkip()
          }}
          onInteractOutside={(event) => event.preventDefault()}
          className="max-w-md space-y-4 overflow-y-auto p-5"
        >
          <DialogTitle className="sr-only">{t('migration.welcome.title')}</DialogTitle>
          <StepDots current={step} />

          {step === 'welcome' && renderWelcome()}
          {step === 'pickPath' && renderPickPath()}
          {step === 'preview' && renderPreview()}
          {step === 'importing' && renderImporting()}
          {step === 'summary' && renderSummary()}
        </DialogContent>
      </DialogRoot>

      <ConfirmDialog
        open={skipConfirmOpen}
        onOpenChange={setSkipConfirmOpen}
        title={t('migration.skip.title', { defaultValue: 'Skip migration?' })}
        description={t('migration.skip.confirm')}
        confirmLabel={t('migration.buttons.skip')}
        onConfirm={handleSkipConfirmed}
      />
    </>
  )
}

// ---------------------------------------------------------------------------
// MigrationGate — wraps the app and shows the wizard on first launch
// ---------------------------------------------------------------------------

interface MigrationGateProps {
  children: React.ReactNode
}

export function MigrationGate({ children }: MigrationGateProps): React.JSX.Element {
  const [dismissed, setDismissed] = useState(false)
  const { user, status: authStatus } = useAuth()
  const { has } = useCapabilities()
  const canMigrate = authStatus === 'authed' && user != null && scopedRoleOf(user) === null && has('system.admin')

  const skipped = (() => {
    try { return localStorage.getItem(MIGRATION_SKIPPED_KEY) === 'true' } catch { return false }
  })()

  const statusQuery = useQuery<MigrationStatus>({
    queryKey: ['migration-status'],
    queryFn: () => api.getMigrationStatus(),
    // Don't retry on error — a missing/slow server shouldn't block the UI.
    retry: false,
    // A skipped wizard stops asking: this ran on every admin's app load.
    enabled: canMigrate && !skipped,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  const status = statusQuery.data
  const showWizard =
    canMigrate &&
    statusQuery.isSuccess &&
    !dismissed &&
    !skipped &&
    status !== undefined &&
    !status.has_data

  return (
    <>
      {children}
      {showWizard && (
        <MigrationWizard
          detectedDir={status.v3_data_dir_detected}
          onClose={() => setDismissed(true)}
        />
      )}
    </>
  )
}
