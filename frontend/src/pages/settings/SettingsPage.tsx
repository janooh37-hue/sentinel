/** Settings: one searchable, capability-filtered index on desktop and phone. */

import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { toast } from '@/lib/toast'
import { searchKey } from '@/lib/searchKey'
import { useTranslation } from 'react-i18next'
import { Loader2, Copy as CopyIcon, ArrowLeft, ArrowRight, ChevronRight } from 'lucide-react'

import {
  api,
  apiErrorMessage,
  type AppSettingsRead,
  type AppSettingsUpdate,
  type SubmitterCreate,
} from '@/lib/api'
import { CapabilityGate } from '@/components/shell/CapabilityGate'
import { useAuth } from '@/lib/authContext'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIsMobile } from '@/lib/useIsMobile'
import { TEMPLATES_CAP } from '@/lib/messageTemplates'
import { copyToClipboard } from '@/lib/clipboard'
import { pickEmployeeName } from '@/lib/employeeName'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { EmailSection } from './EmailSection'
import { ManagersSection } from './ManagersSection'
import { DesignationCatalog } from './DesignationCatalog'
import { SigningSignatureSection } from './SigningSignatureSection'
import { MessageTemplatesSection } from './MessageTemplatesSection'
import { MigrationWizard, MIGRATION_SKIPPED_KEY } from '@/pages/system/MigrationWizard'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

// ---------------------------------------------------------------------------
// Shared building blocks — TAMM vocabulary
// ---------------------------------------------------------------------------

export function SectionCard({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section className="min-w-0 overflow-hidden rounded-2xl bg-surface p-4 sm:p-6">
      <div className="mb-4 border-b border-hairline pb-4">
        <h3 className="text-[1.05em] font-semibold tracking-tight text-foreground">
          {title}
        </h3>
        {description && (
          <p className="mt-1 text-[0.86em] text-muted-foreground">{description}</p>
        )}
      </div>
      {children}
    </section>
  )
}

/** Read-only key/value row. */
function KeyValueRow({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="grid grid-cols-1 gap-1 border-b border-hairline py-3 last:border-0 sm:grid-cols-[minmax(8rem,30%)_minmax(0,1fr)] sm:items-center sm:gap-4">
      <span className="text-sm font-medium text-muted-foreground">
        {label}
      </span>
      <div className="min-w-0 text-[0.9em] text-foreground [overflow-wrap:anywhere]">{children}</div>
    </div>
  )
}

/** Outline pill button (secondary action). */
export function OutlineButton({
  onClick,
  disabled,
  children,
  className = '',
}: {
  onClick: () => void
  disabled?: boolean
  children: React.ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex items-center gap-1.5 rounded-full border border-hairline bg-surface px-4 py-2 text-[0.82em] font-medium text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
    >
      {children}
    </button>
  )
}

/** Primary navy pill (primary action). */
export function PrimaryButton({
  onClick,
  disabled,
  children,
  type = 'button',
}: {
  onClick?: () => void
  disabled?: boolean
  children: React.ReactNode
  type?: 'button' | 'submit'
}): React.JSX.Element {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className="inline-flex items-center gap-1.5 rounded-full bg-primary px-5 py-2 text-[0.85em] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
    >
      {children}
    </button>
  )
}

// ---------------------------------------------------------------------------
// Your account — the signed-in user (distinct from the shared mailbox below)
// ---------------------------------------------------------------------------

function AccountSection(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const { user } = useAuth()

  const roleLabel = ((): string => {
    switch (user?.role) {
      case 'admin':
        return t('settings.account.roleAdmin')
      case 'manager':
        return t('settings.account.roleManager')
      case 'inmate_reporter':
        return t('access.roleName.inmate_reporter')
      case 'fleet_reporter':
        return t('access.roleName.fleet_reporter')
      default:
        return t('settings.account.roleOperator')
    }
  })()

  return (
    <SectionCard
      title={t('settings.account.title')}
      description={t('settings.account.description')}
    >
      <div>
        <KeyValueRow label={t('settings.account.email')}>
          <span className="break-all">{user?.email ?? '—'}</span>
        </KeyValueRow>
        <KeyValueRow label={t('settings.account.name')}>
          {(isAr ? user?.name_ar : user?.name_en) ?? user?.name_en ?? '—'}
        </KeyValueRow>
        <KeyValueRow label={t('settings.account.role')}>{roleLabel}</KeyValueRow>
        {user?.employee_id && (
          <KeyValueRow label={t('settings.account.employeeId')}>
            <span className="font-mono">{user.employee_id}</span>
          </KeyValueRow>
        )}
      </div>
    </SectionCard>
  )
}

function SmsAutosendSection({
  settings,
  onUpdate,
  pending,
}: {
  settings: AppSettingsRead
  onUpdate: (u: AppSettingsUpdate) => void
  pending: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const [confirmEnable, setConfirmEnable] = useState(false)

  return (
    <SectionCard
      title={t('settings.smsAutosend.label')}
      description={t('settings.smsAutosend.hint')}
    >
      <div>
        <label className="flex cursor-pointer items-center gap-2.5 text-[0.86em] text-foreground">
          <input
            type="checkbox"
            checked={settings.sms_autosend_enabled}
            disabled={pending}
            onChange={(e) => e.target.checked ? setConfirmEnable(true) : onUpdate({ sms_autosend_enabled: false })}
            className="h-4 w-4 accent-primary"
          />
          <span>{t('settings.smsAutosend.label')}</span>
        </label>
      </div>
      <ConfirmDialog
        open={confirmEnable}
        onOpenChange={setConfirmEnable}
        title={t('settings.smsAutosend.confirm')}
        description={t('settings.smsAutosend.hint')}
        confirmLabel={t('settings.smsAutosend.enable')}
        onConfirm={() => onUpdate({ sms_autosend_enabled: true })}
      />
    </SectionCard>
  )
}

// ---------------------------------------------------------------------------
// Defaults — inmate report approval manager (admin only; the panel is
// registered for admins alone, matching the PATCH /settings role check)
// ---------------------------------------------------------------------------

function DefaultsSection({
  settings,
  onUpdate,
}: {
  settings: AppSettingsRead
  onUpdate: (u: AppSettingsUpdate) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { data: approvers } = useQuery({
    queryKey: ['books', 'approvers'],
    queryFn: () => api.listApprovers(),
  })
  const { data: managers } = useQuery({
    queryKey: ['managers'],
    queryFn: () => api.listManagers(),
  })
  const managerCounts = new Map<number, number>()
  for (const manager of managers ?? []) {
    if (manager.active && manager.user_id != null) {
      managerCounts.set(manager.user_id, (managerCounts.get(manager.user_id) ?? 0) + 1)
    }
  }
  const eligibleApprovers = (approvers ?? []).filter(
    (approver) => managerCounts.get(approver.id) === 1,
  )
  const inmateReporterManagerUserId = (
    settings as AppSettingsRead & { inmate_reporter_manager_user_id: number | null }
  ).inmate_reporter_manager_user_id

  return (
    <SectionCard
      title={t('settings.defaults.title')}
      description={t('settings.defaults.description')}
    >
      <div className="flex flex-col gap-1.5">
        <label className="text-[0.72em] font-semibold uppercase tracking-[0.1em] text-muted-foreground rtl:tracking-normal">
          {t('settings.defaults.inmateReportApprovalManager')}
        </label>
        <Select
          value={inmateReporterManagerUserId == null ? 'none' : String(inmateReporterManagerUserId)}
          onValueChange={(value) =>
            onUpdate({
              inmate_reporter_manager_user_id: value === 'none' ? null : Number(value),
            } as AppSettingsUpdate)
          }
        >
          <SelectTrigger
            aria-label={t('settings.defaults.inmateReportApprovalManager')}
            className="max-w-md"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none">—</SelectItem>
            {eligibleApprovers.map((approver) => (
              <SelectItem key={approver.id} value={String(approver.id)}>
                {pickEmployeeName({ name_en: approver.name ?? '', name_ar: approver.name_ar }, i18n.language)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </SectionCard>
  )
}

// ---------------------------------------------------------------------------
// Submitters — manager-gated CRUD list
// ---------------------------------------------------------------------------

function SubmittersSection(): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()

  const { data: submitters, isLoading } = useQuery({
    queryKey: ['submitters'],
    queryFn: () => api.listSubmitters(),
  })

  const deleteMut = useMutation({
    mutationFn: (id: number) => api.deleteSubmitter(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['submitters'] })
      toast.success(t('settings.submitters.deletedToast'))
    },
    onError: (e: Error) => toast.error(apiErrorMessage(e)),
  })

  const [showAdd, setShowAdd] = useState(false)
  const [newName, setNewName] = useState('')
  const [newEmpId, setNewEmpId] = useState('')
  const [deleteId, setDeleteId] = useState<number | null>(null)

  const createMut = useMutation({
    mutationFn: (body: SubmitterCreate) => api.createSubmitter(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['submitters'] })
      toast.success(t('settings.submitters.addedToast'))
      setShowAdd(false)
      setNewName('')
      setNewEmpId('')
    },
    onError: (e: Error) => toast.error(apiErrorMessage(e)),
  })

  return (
    <SectionCard
      title={t('settings.submitters.title')}
      description={t('settings.submitters.description')}
    >
      <div className="space-y-2.5">
        {isLoading && (
          <div className="space-y-2">
            {[1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-11 w-full rounded-lg" />
            ))}
          </div>
        )}
        {submitters && submitters.length === 0 && (
          <p className="py-2 text-[0.86em] text-muted-foreground">
            {t('settings.submitters.empty')}
          </p>
        )}
        {submitters?.map((s) => (
          <div
            key={s.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-hairline bg-surface-raised px-4 py-2.5"
          >
            <div className="min-w-0">
              <span className="text-[0.9em] font-medium text-foreground">{s.name}</span>
              {s.employee_id && (
                <span className="ms-2 font-mono text-[0.78em] text-muted-foreground">
                  {s.employee_id}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setDeleteId(s.id)}
              className="ms-auto min-h-11 shrink-0 rounded-full px-3 py-1 text-[0.78em] font-medium text-accent hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-0"
            >
              {t('settings.submitters.delete')}
            </button>
          </div>
        ))}

        {showAdd ? (
          <div className="space-y-2.5 rounded-lg border border-hairline bg-surface-tinted p-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_8rem]">
              <label className="text-[0.72em] font-semibold uppercase tracking-[0.1em] text-muted-foreground rtl:tracking-normal">
                {t('settings.submitters.name')}
                <input
                  autoFocus
                  className="mt-1.5 w-full rounded-lg border border-border bg-surface px-3.5 py-2.5 text-[0.86em] font-normal normal-case tracking-normal text-foreground transition-colors focus:border-primary focus:outline-none focus:ring-3 focus:ring-primary/15"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              </label>
              <label className="text-[0.72em] font-semibold uppercase tracking-[0.1em] text-muted-foreground rtl:tracking-normal">
                {t('settings.submitters.employeeId')}
                <input
                  className="mt-1.5 w-full rounded-lg border border-border bg-surface px-3.5 py-2.5 font-mono text-[0.86em] font-normal normal-case tracking-normal text-foreground transition-colors focus:border-primary focus:outline-none focus:ring-3 focus:ring-primary/15"
                  value={newEmpId}
                  onChange={(e) => setNewEmpId(e.target.value)}
                />
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <OutlineButton onClick={() => setShowAdd(false)}>
                {t('settings.submitters.cancel')}
              </OutlineButton>
              <PrimaryButton
                disabled={!newName.trim() || createMut.isPending}
                onClick={() =>
                  createMut.mutate({ name: newName.trim(), employee_id: newEmpId || null })
                }
              >
                {createMut.isPending && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                )}
                {t('settings.submitters.addAction')}
              </PrimaryButton>
            </div>
          </div>
        ) : (
          <OutlineButton onClick={() => setShowAdd(true)}>
            {t('settings.submitters.add')}
          </OutlineButton>
        )}
      </div>

      <ConfirmDialog
        open={deleteId !== null}
        onOpenChange={(o) => { if (!o) setDeleteId(null) }}
        title={t('settings.submitters.confirmDelete')}
        confirmLabel={t('settings.submitters.delete')}
        onConfirm={() => { if (deleteId !== null) deleteMut.mutate(deleteId) }}
        destructive
      />
    </SectionCard>
  )
}

// ---------------------------------------------------------------------------
// Access requests — admin-gated entry point to the review screen
// ---------------------------------------------------------------------------

function AccessRequestsSection(): React.JSX.Element {
  const { t } = useTranslation()
  const navigate = useNavigate()

  const { data: users, isError, refetch } = useQuery({
    queryKey: ['auth-users'],
    queryFn: () => api.listAuthUsers(),
  })
  const pendingCount = (users ?? []).filter((u) => u.status === 'pending').length

  return (
    <SectionCard
      title={t('access.settingsCard.title')}
      description={t('access.settingsCard.desc')}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        {isError ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
            {t('access.loadError')}
            <OutlineButton onClick={() => void refetch()}>{t('common.retry')}</OutlineButton>
          </div>
        ) : !users ? (
          <Skeleton className="h-5 w-40" />
        ) : pendingCount > 0 ? (
          <span className="inline-flex items-center gap-2 rounded-full bg-accent-soft px-3 py-1 text-[0.84em] font-medium text-accent">
            <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1 text-[0.72em] font-bold text-white">
              {pendingCount}
            </span>
            {t('access.settingsCard.pending', { count: pendingCount })}
          </span>
        ) : (
          <span className="text-[0.86em] text-muted-foreground">
            {t('access.settingsCard.none')}
          </span>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <OutlineButton onClick={() => navigate('/permissions')}>
            {t('access.settingsCard.permissionsCta')}
          </OutlineButton>
          <PrimaryButton onClick={() => navigate('/access-requests')}>
            {t('access.settingsCard.review')}
            <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" strokeWidth={1.8} />
          </PrimaryButton>
        </div>
      </div>
    </SectionCard>
  )
}

// ---------------------------------------------------------------------------
// System — diagnostic info + update check
// ---------------------------------------------------------------------------

function SystemSection(): React.JSX.Element {
  const { t } = useTranslation()
  const [showMigration, setShowMigration] = useState(false)

  const { data: info, isLoading: infoLoading, isError, refetch } = useQuery({
    queryKey: ['system-info'],
    queryFn: () => api.getSystemInfo(),
  })

  const [updateResult, setUpdateResult] = useState<{
    message: string
    ok: boolean
  } | null>(null)
  const [checking, setChecking] = useState(false)

  const handleCheckUpdates = async (): Promise<void> => {
    setChecking(true)
    try {
      const res = await api.checkForUpdates()
      if (res.error) {
        setUpdateResult({ message: res.error, ok: false })
      } else if (res.update_available && res.latest) {
        setUpdateResult({
          message: t('settings.system.updateAvailable', { version: res.latest }),
          ok: false,
        })
      } else {
        setUpdateResult({
          message: t('settings.system.upToDate'),
          ok: true,
        })
      }
    } catch {
      setUpdateResult({ message: t('settings.system.checkFailed'), ok: false })
    } finally {
      setChecking(false)
    }
  }

  function formatUptime(seconds: number): string {
    const h = Math.floor(seconds / 3600)
    const m = Math.floor((seconds % 3600) / 60)
    return `${h}h ${m}m`
  }

  const rows: { label: string; value: string; mono?: boolean }[] = info
    ? [
        { label: t('settings.system.version'), value: info.version },
        { label: t('settings.system.database'), value: info.db_path, mono: true },
        { label: t('settings.system.logFile'), value: info.log_path, mono: true },
        { label: t('settings.system.dataDir'), value: info.data_dir, mono: true },
        { label: t('settings.system.python'), value: info.python_version },
        { label: t('settings.system.platform'), value: info.platform },
        { label: t('settings.system.uptime'), value: formatUptime(info.uptime_seconds) },
      ]
    : []

  return (
    <SectionCard
      title={t('settings.system.title')}
      description={t('settings.system.description')}
    >
      {infoLoading ? (
        <div className="space-y-2">
          {[1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-8 w-full rounded-md" />
          ))}
        </div>
      ) : isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
          {t('settings.system.loadError')}
          <OutlineButton onClick={() => void refetch()}>{t('common.retry')}</OutlineButton>
        </div>
      ) : (
        <div>
          {rows.map((row) => (
            <KeyValueRow key={row.label} label={row.label}>
              <span
                dir={row.mono ? 'ltr' : 'auto'}
                className={
                  row.mono
                    ? 'break-all font-mono text-[0.82em] text-foreground'
                    : 'text-[0.9em] text-foreground'
                }
              >
                {row.value}
              </span>
            </KeyValueRow>
          ))}
        </div>
      )}

      <div className="mt-5 flex flex-wrap items-center gap-2.5">
        <OutlineButton onClick={() => void handleCheckUpdates()} disabled={checking}>
          {checking
            ? t('settings.system.checking')
            : t('settings.system.checkUpdates')}
        </OutlineButton>
        {updateResult && (
          <span
            className={
              updateResult.ok
                ? 'text-[0.82em] text-success'
                : 'text-[0.82em] text-accent'
            }
          >
            {updateResult.message}
          </span>
        )}
        <CapabilityGate cap="system.admin">
          <OutlineButton
            onClick={() => {
              try {
                localStorage.removeItem(MIGRATION_SKIPPED_KEY)
              } catch {
                /* ignore */
              }
              setShowMigration(true)
            }}
          >
            {t('migration.buttons.runMigration')}
          </OutlineButton>
          {showMigration && (
            <MigrationWizard detectedDir={null} onClose={() => setShowMigration(false)} />
          )}
        </CapabilityGate>
      </div>
    </SectionCard>
  )
}

// ---------------------------------------------------------------------------
// Advanced — admin gate + path copy (manager-gated)
// ---------------------------------------------------------------------------

function AdvancedSection({
  settings,
}: {
  settings: AppSettingsRead
}): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()

  const { data: info } = useQuery({
    queryKey: ['system-info'],
    queryFn: () => api.getSystemInfo(),
  })

  const [gateChange, setGateChange] = useState<boolean | null>(null)
  const adminMut = useMutation({
    mutationFn: (enabled: boolean) => api.setAdminKey(enabled),
    onSuccess: (res) => {
      qc.setQueryData<AppSettingsRead>(['settings'], (current) =>
        current && { ...current, admin_gate_enabled: res.admin_gate_enabled },
      )
      toast.success(
        res.admin_gate_enabled
          ? t('settings.advanced.adminGateOnToast')
          : t('settings.advanced.adminGateOffToast'),
      )
    },
    onError: (e: Error) => toast.error(apiErrorMessage(e)),
  })

  function copyPath(path: string): void {
    void copyToClipboard(path).then((ok) => {
      if (ok) toast.success(t('settings.advanced.pathCopiedToast'))
    })
  }

  return (
    <SectionCard
      title={t('settings.advanced.title')}
      description={t('settings.advanced.description')}
    >
      <div className="space-y-1">
        <KeyValueRow label={t('settings.advanced.adminGate')}>
          <label className="inline-flex cursor-pointer items-center gap-2 text-[0.86em] text-foreground">
            <input
              type="checkbox"
              checked={settings.admin_gate_enabled}
              disabled={adminMut.isPending}
              aria-label={t('settings.advanced.adminGate')}
              onChange={(e) => setGateChange(e.target.checked)}
              className="h-4 w-4 accent-primary"
            />
            {t('settings.advanced.adminGateEnabled')}
          </label>
        </KeyValueRow>
        {gateChange !== null && (
          <ConfirmDialog
            open
            onOpenChange={(open) => { if (!open) setGateChange(null) }}
            title={t('settings.advanced.adminGate')}
            description={t(gateChange ? 'settings.advanced.createKey' : 'settings.advanced.removeKey')}
            confirmLabel={t(gateChange ? 'settings.advanced.enable' : 'settings.advanced.disable')}
            destructive={!gateChange}
            onConfirm={() => adminMut.mutate(gateChange)}
          />
        )}
        {info && (
          <>
            <KeyValueRow label={t('settings.advanced.dataDir')}>
              <div className="flex items-center gap-2.5">
                <span className="truncate font-mono text-[0.82em] text-muted-foreground">
                  {info.data_dir}
                </span>
                <OutlineButton onClick={() => copyPath(info.data_dir)}>
                  <CopyIcon className="h-3.5 w-3.5" strokeWidth={1.7} />
                  {t('settings.advanced.copy')}
                </OutlineButton>
              </div>
            </KeyValueRow>
            <KeyValueRow label={t('settings.advanced.logFile')}>
              <div className="flex items-center gap-2.5">
                <span className="truncate font-mono text-[0.82em] text-muted-foreground">
                  {info.log_path}
                </span>
                <OutlineButton onClick={() => copyPath(info.log_path)}>
                  <CopyIcon className="h-3.5 w-3.5" strokeWidth={1.7} />
                  {t('settings.advanced.copy')}
                </OutlineButton>
              </div>
            </KeyValueRow>
          </>
        )}
      </div>
    </SectionCard>
  )
}

// ---------------------------------------------------------------------------
// Main SettingsPage
// ---------------------------------------------------------------------------

type SettingsPanelId =
  | 'account'
  | 'signing'
  | 'defaults'
  | 'submitters'
  | 'designations'
  | 'managers'
  | 'email'
  | 'sms'
  | 'messageTemplates'
  | 'access'
  | 'system'
  | 'advanced'

interface SettingsPanelItem {
  id: SettingsPanelId
  title: string
  description: string
  controls?: string[]
}

interface SettingsCategory {
  id: string
  label: string
  panels: SettingsPanelItem[]
}

interface SettingsIndexDraft {
  search: string
  scrollTop: number
}

interface SettingsHistoryState {
  settingsIndex?: SettingsIndexDraft & { key: string }
  settingsReturnIndexKey?: string
}

// A POP can't update the history entry it left. Keep newer snapshots in
// app memory, not in the Settings component that can unmount between visits.
const settingsIndexDrafts = new WeakMap<QueryClient, Map<string, SettingsIndexDraft>>()

export function SettingsPage(): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'
  const isMobile = useIsMobile()
  const location = useLocation()
  const navigate = useNavigate()
  const panelParam = isMobile ? new URLSearchParams(location.search).get('panel') : null
  const historyState = location.state as SettingsHistoryState | null
  const savedIndex = historyState?.settingsIndex
  const returnIndexKey = historyState?.settingsReturnIndexKey
  const indexKey = savedIndex?.key ?? location.key
  const scrollRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const indexRef = useRef<HTMLElement>(null)
  const indexHeadingRef = useRef<HTMLHeadingElement>(null)
  const previousDetail = useRef<{ id: SettingsPanelId; indexKey: string | undefined }>(null)
  const [activePanel, setActivePanel] = useState<SettingsPanelId>('account')
  const [indexSearch, setIndexSearch] = useState<{ key: string; value: string } | null>(null)
  const searchIndexKey = !isMobile && returnIndexKey ? returnIndexKey : indexKey
  const draftKey = `${user?.id}:${searchIndexKey}`
  const savedSearch = savedIndex?.search ?? ''
  const savedScrollTop = savedIndex?.scrollTop ?? 0
  const search = indexSearch?.key === draftKey
    ? indexSearch.value
    : settingsIndexDrafts.get(qc)?.get(draftKey)?.search ?? savedSearch
  const mobileIndexRef = useCallback((list: HTMLDivElement | null) => {
    scrollRef.current = list
    if (!list) return
    const input = searchRef.current
    list.scrollTop = settingsIndexDrafts.get(qc)?.get(draftKey)?.scrollTop ?? savedScrollTop
    return () => {
      const search = input?.value ?? savedSearch
      const scrollTop = list.scrollTop
      const drafts = settingsIndexDrafts.get(qc)
      if (search === savedSearch && scrollTop === savedScrollTop) {
        drafts?.delete(draftKey)
      } else if (drafts) {
        drafts.set(draftKey, { search, scrollTop })
      } else {
        settingsIndexDrafts.set(qc, new Map([[draftKey, { search, scrollTop }]]))
      }
      scrollRef.current = null
    }
  }, [qc, draftKey, savedSearch, savedScrollTop])

  const { data: settings, isError, refetch } = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.getSettings(),
  })

  const updateMut = useMutation({
    scope: { id: 'settings' },
    mutationFn: (body: AppSettingsUpdate) => api.updateSettings(body),
    onSuccess: (updated) => {
      qc.setQueryData(['settings'], updated)
      toast.success(t('settings.savedToast'))
    },
    onError: (e: Error) => toast.error(apiErrorMessage(e)),
  })

  const handleUpdate = (body: AppSettingsUpdate): void => {
    updateMut.mutate(body)
  }

  const panels: Record<SettingsPanelId, SettingsPanelItem> = {
    account: {
      id: 'account',
      title: t('settings.account.title'),
      description: t('settings.account.description'),
      controls: [t('settings.account.email'), t('settings.account.name'), t('settings.account.role')],
    },
    signing: {
      id: 'signing',
      title: t('settings.signingSignature.title'),
      description: t('settings.signingSignature.description'),
    },
    defaults: {
      id: 'defaults',
      title: t('settings.defaults.title'),
      description: t('settings.defaults.description'),
      controls: [t('settings.defaults.inmateReportApprovalManager')],
    },
    submitters: {
      id: 'submitters',
      title: t('settings.submitters.title'),
      description: t('settings.submitters.description'),
    },
    designations: {
      id: 'designations',
      title: t('timesheet.designations.title'),
      description: t('timesheet.designations.description'),
    },
    managers: {
      id: 'managers',
      title: t('settings.managers.title'),
      description: t('settings.managers.description'),
    },
    email: {
      id: 'email',
      title: t('settings.email.heading'),
      description: t('settings.email.description'),
    },
    sms: {
      id: 'sms',
      title: t('settings.smsAutosend.label'),
      description: t('settings.smsAutosend.hint'),
    },
    messageTemplates: {
      id: 'messageTemplates',
      title: t('msgTemplates.settings.title'),
      description: t('msgTemplates.settings.description'),
    },
    access: {
      id: 'access',
      title: t('access.settingsCard.title'),
      description: t('access.settingsCard.desc'),
    },
    system: {
      id: 'system',
      title: t('settings.system.title'),
      description: t('settings.system.description'),
      controls: [
        t('settings.system.checkUpdates'), t('settings.system.version'), t('settings.system.database'),
        t('settings.system.logFile'), t('settings.system.dataDir'), t('settings.system.uptime'),
        ...(has('system.admin') ? [t('migration.buttons.runMigration')] : []),
      ],
    },
    advanced: {
      id: 'advanced',
      title: t('settings.advanced.title'),
      description: t('settings.advanced.description'),
      controls: [t('settings.advanced.adminGate'), t('settings.advanced.dataDir'), t('settings.advanced.logFile')],
    },
  }

  const categories = ([
    {
      id: 'profile',
      label: t('settings.navigation.profile'),
      panels: [panels.account, panels.signing],
    },
    {
      id: 'documents',
      label: t('settings.navigation.documents'),
      panels: [
        // Defaults holds one control, and only an admin may change it.
        ...(has('settings.edit') ? [...(isAdmin ? [panels.defaults] : []), panels.managers] : []),
        ...(has('submitters.manage') ? [panels.submitters] : []),
        // The catalog's only effect is the order the two monthly workbooks
        // print, so it belongs with the other "what our paperwork says"
        // panels. `timesheet.edit` per amendment A3: managers only.
        ...(has('timesheet.edit') ? [panels.designations] : []),
      ],
    },
    {
      id: 'communications',
      label: t('settings.navigation.communications'),
      panels: [
        ...(has('email.manage') ? [panels.email] : []),
        ...(has('settings.edit') ? [panels.sms] : []),
        ...(has(TEMPLATES_CAP) ? [panels.messageTemplates] : []),
      ],
    },
    {
      id: 'administration',
      label: t('settings.navigation.administration'),
      panels: [
        ...(has('users.manage') ? [panels.access] : []),
        panels.system,
        ...(has('system.admin') ? [panels.advanced] : []),
      ],
    },
  ] satisfies SettingsCategory[]).filter((category) => category.panels.length > 0)

  const requestedPanelId = isMobile ? panelParam : activePanel
  const selectedPanel = categories.find(({ panels }) => panels.some(({ id }) => id === requestedPanelId))
    ?.panels.find(({ id }) => id === requestedPanelId)
  const mobilePanelId = isMobile ? selectedPanel?.id : undefined
  const selectedPanelId = selectedPanel?.id ?? 'account'

  useLayoutEffect(() => {
    const previous = previousDetail.current
    previousDetail.current = mobilePanelId ? { id: mobilePanelId, indexKey: returnIndexKey } : null
    const list = scrollRef.current
    if (!isMobile || mobilePanelId || !list || !previous) return
    const row = previous.indexKey === indexKey
      ? list.querySelector<HTMLButtonElement>(`[data-settings-panel="${previous.id}"]`)
      : null
    const target = row ?? indexHeadingRef.current
    target?.focus({ preventScroll: true })
  }, [isMobile, mobilePanelId, indexKey, returnIndexKey])

  const panelLocation = (panelId?: SettingsPanelId) => {
    const params = new URLSearchParams(location.search)
    if (panelId) params.set('panel', panelId)
    else params.delete('panel')
    return { search: params.toString(), hash: location.hash }
  }

  const openMobilePanel = async (panelId: SettingsPanelId) => {
    const scrollTop = scrollRef.current?.scrollTop ?? 0
    if (savedSearch !== search || savedScrollTop !== scrollTop) {
      await navigate(location, {
        replace: true,
        state: { ...historyState, settingsIndex: { key: indexKey, search, scrollTop } },
      })
    }
    await navigate(panelLocation(panelId), { state: { settingsReturnIndexKey: indexKey } })
  }

  const needle = searchKey(search)
  const matches = (text: string): boolean => searchKey(text).includes(needle)
  const visibleCategories = needle ? categories.map((category) => ({
    ...category,
    panels: category.panels.filter((panel) =>
      matches(category.label) || matches(panel.title) || matches(panel.description) || panel.controls?.some(matches),
    ),
  })).filter((category) => category.panels.length > 0) : categories

  const settingsFallback = isError ? (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl bg-surface p-5 text-sm">
      {t('settings.navigation.loadError')}
      <OutlineButton onClick={() => void refetch()}>{t('common.retry')}</OutlineButton>
    </div>
  ) : (
    <div className="space-y-3 rounded-2xl bg-surface p-4 sm:p-6">
      <Skeleton className="h-6 w-48 rounded-md" />
      <Skeleton className="h-4 w-72 max-w-full rounded-md" />
      <Skeleton className="h-40 w-full rounded-xl" />
    </div>
  )

  const renderSelectedPanel = (): React.JSX.Element => {
    switch (selectedPanelId) {
      case 'account':
        return <AccountSection />
      case 'signing':
        return settings ? (
          <SigningSignatureSection settings={settings} onUpdate={handleUpdate} />
        ) : (
          <SigningSignatureSection />
        )
      case 'defaults':
        return settings ? (
          <DefaultsSection settings={settings} onUpdate={handleUpdate} />
        ) : settingsFallback
      case 'submitters':
        return <SubmittersSection />
      case 'designations':
        return <DesignationCatalog />
      case 'managers':
        return <ManagersSection />
      case 'email':
        return <EmailSection />
      case 'sms':
        return settings ? (
          <SmsAutosendSection settings={settings} onUpdate={handleUpdate} pending={updateMut.isPending} />
        ) : settingsFallback
      case 'messageTemplates':
        return <MessageTemplatesSection />
      case 'access':
        return <AccessRequestsSection />
      case 'system':
        return <SystemSection />
      case 'advanced':
        return settings ? <AdvancedSection settings={settings} /> : settingsFallback
    }
  }

  if (mobilePanelId) {
    return (
      <div key={mobilePanelId} className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-background">
        <header className="sticky top-0 z-10 flex items-center gap-3 border-b border-hairline bg-surface px-3 py-1">
          <button
            type="button"
            autoFocus
            onClick={() => {
              if (returnIndexKey) void navigate(-1)
              else void navigate(panelLocation(), { replace: true, state: location.state })
            }}
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-lg px-2 text-sm font-medium hover:bg-surface-tinted"
          >
            <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
            {t('ledger.outlook.back')}
          </button>
          <h1 className="min-w-0 text-sm font-semibold">{panels[selectedPanelId].title}</h1>
        </header>
        <section aria-label={panels[selectedPanelId].title} className="min-w-0 px-3 pb-10 pt-4">
          {renderSelectedPanel()}
        </section>
      </div>
    )
  }

  return (
    <div
      key={isMobile ? `index:${indexKey}` : undefined}
      ref={isMobile ? mobileIndexRef : scrollRef}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-background"
    >
      <div className="mx-auto w-full max-w-[1180px] px-4 pb-10 pt-4 lg:px-8 lg:pt-6">
        <h1 ref={indexHeadingRef} tabIndex={isMobile ? -1 : undefined} className="mb-4 text-2xl font-semibold text-foreground">{t('settings.title')}</h1>
        <div className="grid items-start gap-5 md:grid-cols-[15rem_minmax(0,1fr)] lg:grid-cols-[18rem_minmax(0,1fr)]">
          <nav
            ref={indexRef}
            aria-label={t('settings.navigation.categories')}
            className="min-w-0 space-y-4 md:sticky md:top-3 md:max-h-[calc(100dvh-8rem)] md:overflow-y-auto md:px-1 md:pb-3"
          >
            <div className="sticky top-0 z-10 bg-background py-1">
              <Input
                ref={searchRef}
                type="search"
                value={search}
                onChange={(event) => {
                  setIndexSearch({ key: draftKey, value: event.target.value })
                  const container = isMobile ? scrollRef.current : indexRef.current
                  if (container) container.scrollTop = 0
                }}
                aria-label={t('settings.navigation.search')}
                placeholder={t('settings.navigation.search')}
                className="h-11 bg-surface"
              />
            </div>
            {visibleCategories.length === 0 && (
              <p role="status" className="px-2 text-sm text-muted-foreground">{t('settings.navigation.noMatches')}</p>
            )}
            {visibleCategories.map((category) => (
              <div key={category.id}>
                <h2 className="mb-1 px-2 text-xs font-semibold text-muted-foreground">{category.label}</h2>
                <div className="divide-y divide-hairline rounded-xl border border-hairline bg-surface md:divide-y-0 md:border-0 md:bg-transparent">
                  {category.panels.map((panel) => {
                    const active = panel.id === selectedPanelId
                    const matchedControl = needle && panel.controls?.find(matches)
                    return (
                      <button
                        key={panel.id}
                        type="button"
                        data-settings-panel={panel.id}
                        aria-current={active && !isMobile ? 'page' : undefined}
                        onClick={() => {
                          if (isMobile) {
                            void openMobilePanel(panel.id)
                          } else {
                            setActivePanel(panel.id)
                            if (scrollRef.current) scrollRef.current.scrollTop = 0
                          }
                        }}
                        className={`flex min-h-11 w-full items-center gap-2 px-3 py-3 text-start text-sm first:rounded-t-xl last:rounded-b-xl md:rounded-lg md:py-2 ${
                          active && !isMobile ? 'bg-primary-soft font-semibold text-primary' : 'font-medium hover:bg-surface-tinted'
                        }`}
                      >
                        <span className="min-w-0 flex-1">
                          {panel.title}
                          {(matchedControl || isMobile || needle) && (
                            <span className="mt-0.5 line-clamp-2 text-xs font-normal leading-relaxed text-muted-foreground">
                              {matchedControl || panel.description}
                            </span>
                          )}
                        </span>
                        {(active || isMobile) && <ChevronRight className="h-4 w-4 shrink-0 rtl:rotate-180" aria-hidden />}
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
          </nav>
          {!isMobile && (
            <section aria-label={panels[selectedPanelId].title} className="min-w-0">
              {renderSelectedPanel()}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
