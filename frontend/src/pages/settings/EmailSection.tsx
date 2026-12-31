/**
 * EmailSection — IONOS IMAP mailbox, signature, linked employee.
 *
 * Layout, top to bottom:
 *   1. Saved-mailbox status: what GSSG holds now (address, password, sync).
 *   2. Mailbox form (details, folders, sync) with Save. Test connection and
 *      Sync now act on the SAVED account, so they wait until edits are saved.
 *   3. Administrator-confirmed employee identity (read-only) and signature.
 *   4. Remove mailbox (admins only), separate from the everyday actions.
 *
 * IONOS-only: imap_host/smtp_host are baked in at save-time. The password is
 * masked and only sent when the user types a new one.
 */

import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'
import {
  Mail,
  RefreshCw,
  Plug,
  Trash2,
  Loader2,
  Eye,
  EyeOff,
} from 'lucide-react'

import { ApiError, api, apiErrorMessage } from '@/lib/api'
import type { EmailAccountRead, EmailAccountUpsert } from '@/lib/api'
import { ledgerUnreadCountKey } from '@/lib/useLedgerUnreadCount'
import { parseUtcMs } from '@/lib/time'
import { useIdentity } from '@/lib/useIdentity'
import { useCapabilities } from '@/lib/useCapabilities'
import { EMAIL_MANAGE_CAP } from '@/lib/paperAccess'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { DefaultAvatar } from '@/components/employees/DefaultAvatar'
import { SignatureSection } from './SignatureSection'

const DEFAULTS: EmailAccountUpsert = {
  email: '',
  imap_host: 'imap.ionos.com',
  imap_port: 993,
  use_ssl: true,
  username: '',
  password: '',
  smtp_host: 'smtp.ionos.com',
  smtp_port: 587,
  smtp_use_tls: true,
  sent_folder: 'Sent',
  drafts_folder: 'Drafts',
  inbox_folder: 'INBOX',
  enabled: true,
  sync_interval_minutes: 5,
}

/** A role mailbox on a reserved example domain: never a real person's address. */
const ADDRESS_EXAMPLE = 'office@example.com'

function formFromAccount(account: EmailAccountRead): EmailAccountUpsert {
  return {
    email: account.email,
    imap_host: account.imap_host,
    imap_port: account.imap_port,
    use_ssl: account.use_ssl,
    username: account.username,
    password: '',
    smtp_host: account.smtp_host,
    smtp_port: account.smtp_port,
    smtp_use_tls: account.smtp_use_tls,
    sent_folder: account.sent_folder,
    drafts_folder: account.drafts_folder,
    inbox_folder: account.inbox_folder,
    enabled: account.enabled,
    sync_interval_minutes: account.sync_interval_minutes,
  }
}

type EmailFormEdits = Partial<EmailAccountUpsert>

function discardSavedEdits(
  current: EmailFormEdits,
  submitted: EmailFormEdits,
): EmailFormEdits {
  if (current === submitted) return {}
  const remaining = { ...current }
  for (const key of Object.keys(submitted) as Array<keyof EmailAccountUpsert>) {
    if (current[key] === submitted[key]) delete remaining[key]
  }
  return remaining
}

/** True when an edit differs from what the server holds; a typed password always counts. */
function hasUnsavedEdits(edits: EmailFormEdits, saved: EmailAccountUpsert): boolean {
  return (Object.keys(edits) as Array<keyof EmailAccountUpsert>).some((key) =>
    key === 'password' ? !!edits.password : edits[key] !== saved[key],
  )
}

// ---------------------------------------------------------------------------
// Inline pill button helpers — TAMM vocabulary
// ---------------------------------------------------------------------------

const OUTLINE_PILL =
  'inline-flex min-h-10 items-center gap-1.5 rounded-full border border-hairline bg-surface px-4 py-2 text-[0.82em] font-medium text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50'
const PRIMARY_PILL =
  'inline-flex min-h-10 items-center gap-1.5 rounded-full bg-primary px-5 py-2 text-[0.85em] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50'
const DESTRUCTIVE_PILL =
  'inline-flex min-h-10 items-center gap-1.5 rounded-full bg-accent px-4 py-2 text-[0.82em] font-semibold text-white transition-colors hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50'
const INPUT_BASE =
  'w-full rounded-lg border border-border bg-surface px-3.5 py-2.5 text-[0.9em] text-foreground placeholder:text-muted-foreground transition-colors focus:border-primary focus:outline-none focus:ring-3 focus:ring-primary/15 disabled:cursor-not-allowed disabled:opacity-60'
const FIELD_LABEL =
  'text-[0.72em] font-semibold uppercase tracking-[0.1em] text-muted-foreground rtl:tracking-normal'
const FIELD_HINT = 'text-[0.76em] leading-snug text-muted-foreground'
const GROUP_LEGEND = 'mb-3 text-[0.86em] font-semibold text-foreground'

// ---------------------------------------------------------------------------
// EmailSection
// ---------------------------------------------------------------------------

export function EmailSection(): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const canManage = has(EMAIL_MANAGE_CAP)

  const accountQuery = useQuery({
    queryKey: ['email-account'],
    queryFn: () => api.getEmailAccount(),
    enabled: canManage,
    staleTime: 5_000,
  })

  const { identity, isAdmin } = useIdentity()

  const account = accountQuery.data
  // Sparse overrides let async/refreshed account data update untouched fields
  // without replacing anything the user has typed.
  const [formEdits, setFormEdits] = useState<EmailFormEdits>({})
  const loadedForm = useMemo(
    () => account ? formFromAccount(account) : DEFAULTS,
    [account],
  )
  const form = useMemo(() => ({ ...loadedForm, ...formEdits }), [formEdits, loadedForm])
  const [showPassword, setShowPassword] = useState(false)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)

  const dateFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(isAr ? 'ar-AE' : 'en-GB', {
        dateStyle: 'medium',
        timeStyle: 'short',
        numberingSystem: 'latn',
      }),
    [isAr],
  )

  const refreshMailboxState = (): void => {
    void qc.invalidateQueries({ queryKey: ['email-account'] })
    void qc.invalidateQueries({ queryKey: ['email-sync-status'] })
    void qc.invalidateQueries({ queryKey: ['dashboard'] })
  }

  const saveMutation = useMutation({
    mutationFn: ({ body }: { body: EmailAccountUpsert; submittedEdits: EmailFormEdits }) =>
      api.upsertEmailAccount(body),
    onSuccess: (saved, { submittedEdits }) => {
      qc.setQueryData(['email-account'], saved)
      setFormEdits((current) => discardSavedEdits(current, submittedEdits))
      toast.success(t('settings.email.saved'))
      refreshMailboxState()
    },
    onError: (err) =>
      toast.error(apiErrorMessage(err)),
  })

  const testMutation = useMutation({
    onMutate: () => toast.loading(t('settings.email.testing')),
    mutationFn: () => api.testEmailConnection(),
    onSuccess: (_data, _vars, toastId) =>
      toast.success(t('settings.email.testOk'), { id: toastId }),
    onError: (err, _vars, toastId) =>
      toast.error(t('settings.email.testFailed'), {
        id: toastId,
        description: apiErrorMessage(err),
      }),
  })

  const syncMutation = useMutation({
    onMutate: () => toast.loading(t('dashboard.widgets.emailSync.syncingToast')),
    mutationFn: () => api.syncEmail(),
    onSuccess: (r, _vars, toastId) => {
      const counts = t('settings.email.syncOk', {
        imported: r.imported,
        skipped: r.skipped_duplicate,
      })
      // A sync that reached the server can still fail some folders; it must
      // not read as a clean success.
      if (r.errors?.length) {
        toast.warning(t('settings.email.syncPartial'), { id: toastId, description: counts })
      } else {
        toast.success(counts, { id: toastId })
      }
      refreshMailboxState()
      void qc.invalidateQueries({ queryKey: ['ledger'] })
      void qc.invalidateQueries({ queryKey: ledgerUnreadCountKey })
    },
    onError: (err, _vars, toastId) => {
      toast.error(
        err instanceof ApiError && err.status === 409
          ? t('settings.email.syncBusy')
          : apiErrorMessage(err),
        { id: toastId },
      )
      void qc.invalidateQueries({ queryKey: ['email-account'] })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: () => api.deleteEmailAccount(),
    onSuccess: () => {
      toast.success(t('settings.email.deleted'))
      qc.setQueryData(['email-account'], null)
      setFormEdits({})
      refreshMailboxState()
    },
    onError: (err) =>
      toast.error(apiErrorMessage(err)),
  })

  const update = <K extends keyof EmailAccountUpsert>(
    key: K,
    value: EmailAccountUpsert[K],
  ): void => {
    setFormEdits((edits) => ({ ...edits, [key]: value }))
  }

  const handleSave = (): void => {
    // Bake IONOS defaults into every payload — GSSG is IONOS-only.
    // Send `password` only if non-empty (preserves existing on PATCH-like edits).
    const payload: EmailAccountUpsert = {
      ...form,
      imap_host: 'imap.ionos.com',
      imap_port: 993,
      use_ssl: true,
      smtp_host: 'smtp.ionos.com',
      smtp_port: 587,
      smtp_use_tls: true,
      // Preserve the email account's existing linked-employee metadata.
      linked_employee_id: account?.linked_employee_id ?? null,
    }
    if (!payload.password) delete (payload as Record<string, unknown>).password
    saveMutation.mutate({ body: payload, submittedEdits: formEdits })
  }

  const hasAccount = !!account
  const isDirty = hasUnsavedEdits(formEdits, loadedForm)
  // Saving before the account has loaded would replace saved folders and
  // settings with the defaults shown in the empty form.
  const canSave =
    accountQuery.isSuccess &&
    !saveMutation.isPending &&
    !!form.email.trim() &&
    !!form.username.trim() &&
    (hasAccount || !!form.password) &&
    (!hasAccount || isDirty)
  // Test and Sync run against the saved account, never the form.
  const savedActionsBlocked = isDirty || saveMutation.isPending
  const canSync = !!account?.enabled && !savedActionsBlocked && !syncMutation.isPending

  const actionsHint = !account
    ? null
    : isDirty
      ? t('settings.email.unsaved')
      : !account.enabled
        ? t('settings.email.syncDisabledHint')
        : t('settings.email.allSaved')

  const syncSummary = !account
    ? null
    : !account.enabled
      ? t('settings.email.syncOff')
      : account.sync_interval_minutes > 0
        ? t('settings.email.syncEvery', {
            interval: t('dashboard.widgets.emailSync.minutesUnit', {
              count: account.sync_interval_minutes,
            }),
          })
        : t('settings.email.syncManualOnly')

  if (!canManage) return null

  return (
    <section className="rounded-2xl bg-surface p-4 sm:p-6">
      {/* Section header */}
      <div className="mb-4 border-b border-hairline pb-4">
        <h3 className="text-[1.05em] font-semibold tracking-tight text-foreground">
          {t('settings.email.heading')}
        </h3>
        <p className="mt-1 text-[0.86em] text-muted-foreground">
          {t('settings.email.description')}
        </p>
      </div>

      {/* IONOS-only notice */}
      <div className="mb-5 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-soft px-3.5 py-2.5 text-[0.82em] text-warning">
        <Mail className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
        <span>{t('settings.email.ionosOnly')}</span>
      </div>

      {/* Saved-mailbox status: what GSSG holds now, apart from unsaved edits */}
      <div
        aria-labelledby="email-status-heading"
        role="region"
        className="mb-5 rounded-lg border border-hairline bg-surface-tinted px-3.5 py-3 text-[0.84em]"
      >
        <h4 id="email-status-heading" className={FIELD_LABEL}>
          {t('settings.email.statusHeading')}
        </h4>
        {accountQuery.isPending ? (
          <p className="mt-1.5 text-muted-foreground">{t('common.loading')}</p>
        ) : accountQuery.isError ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-2.5">
            <p className="text-accent">{t('settings.email.loadFailed')}</p>
            <button type="button" className={OUTLINE_PILL} onClick={() => void accountQuery.refetch()}>
              {t('common.retry')}
            </button>
          </div>
        ) : account ? (
          <div className="mt-1.5 flex flex-col gap-1">
            <p className="font-semibold text-foreground">
              <bdi dir="ltr">{account.email}</bdi>
            </p>
            <p className="text-muted-foreground">
              {account.has_password
                ? t('settings.email.passwordSaved')
                : t('settings.email.passwordMissing')}
              {' · '}
              {syncSummary}
            </p>
            <p className="text-muted-foreground">
              {account.last_synced_at
                ? t('settings.email.lastSynced', {
                    date: dateFormat.format(parseUtcMs(account.last_synced_at)),
                    count: account.last_sync_count,
                  })
                : t('settings.email.neverSynced')}
            </p>
            {account.last_sync_error && (
              <p className="text-accent">
                {t('settings.email.lastError')}:{' '}
                <bdi dir="ltr" className="break-words">{account.last_sync_error}</bdi>
              </p>
            )}
          </div>
        ) : (
          <div className="mt-1.5 flex flex-col gap-1">
            <p className="font-semibold text-foreground">{t('settings.email.statusNotSetUp')}</p>
            <p className="text-muted-foreground">{t('settings.email.statusNotSetUpHint')}</p>
          </div>
        )}
      </div>

      {/* Account form */}
      <fieldset className="min-w-0">
        <legend className={GROUP_LEGEND}>{t('settings.email.detailsHeading')}</legend>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="email-address" className={FIELD_LABEL}>
              {t('settings.email.address')}
              <span className="ms-0.5 text-accent">*</span>
            </label>
            <input
              id="email-address"
              type="email"
              dir="ltr"
              value={form.email}
              onChange={(e) => update('email', e.target.value)}
              placeholder={ADDRESS_EXAMPLE}
              autoComplete="off"
              className={`${INPUT_BASE} text-start`}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="email-username" className={FIELD_LABEL}>
              {t('settings.email.username')}
              <span className="ms-0.5 text-accent">*</span>
            </label>
            <input
              id="email-username"
              dir="ltr"
              value={form.username}
              onChange={(e) => update('username', e.target.value)}
              placeholder={ADDRESS_EXAMPLE}
              autoComplete="off"
              aria-describedby="email-username-hint"
              className={`${INPUT_BASE} text-start`}
            />
            <p id="email-username-hint" className={FIELD_HINT}>
              {t('settings.email.usernameHint')}
            </p>
          </div>

          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <label htmlFor="email-password" className={FIELD_LABEL}>
              {hasAccount ? t('settings.email.newPassword') : t('settings.email.password')}
              {!hasAccount && <span className="ms-0.5 text-accent">*</span>}
            </label>
            <div className="relative" dir="ltr">
              <input
                id="email-password"
                type={showPassword ? 'text' : 'password'}
                value={form.password ?? ''}
                onChange={(e) => update('password', e.target.value)}
                aria-describedby={hasAccount ? 'email-password-hint' : undefined}
                className={`${INPUT_BASE} pe-10 text-start`}
                autoComplete="new-password"
              />
              <button
                type="button"
                onClick={() => setShowPassword((s) => !s)}
                className="absolute inset-y-0 end-0 flex w-10 items-center justify-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:text-foreground"
                aria-label={
                  showPassword
                    ? t('settings.email.hidePassword')
                    : t('settings.email.showPassword')
                }
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" strokeWidth={1.7} />
                ) : (
                  <Eye className="h-4 w-4" strokeWidth={1.7} />
                )}
              </button>
            </div>
            {hasAccount && (
              <p id="email-password-hint" className={FIELD_HINT}>
                {t('settings.email.passwordKeep')}
              </p>
            )}
          </div>
        </div>
      </fieldset>

      <div className="mt-5 border-t border-hairline pt-4">
      <fieldset className="min-w-0">
        <legend className={GROUP_LEGEND}>{t('settings.email.foldersHeading')}</legend>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="email-inbox" className={FIELD_LABEL}>
              {t('settings.email.inboxFolder')}
            </label>
            <input
              id="email-inbox"
              dir="ltr"
              value={form.inbox_folder}
              onChange={(e) => update('inbox_folder', e.target.value)}
              className={`${INPUT_BASE} text-start`}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="email-sent" className={FIELD_LABEL}>
              {t('settings.email.sentFolder')}
            </label>
            <input
              id="email-sent"
              dir="ltr"
              value={form.sent_folder}
              onChange={(e) => update('sent_folder', e.target.value)}
              className={`${INPUT_BASE} text-start`}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="email-drafts" className={FIELD_LABEL}>
              {t('settings.email.draftsFolder')}
            </label>
            <input
              id="email-drafts"
              dir="ltr"
              value={form.drafts_folder}
              onChange={(e) => update('drafts_folder', e.target.value)}
              aria-describedby="email-drafts-hint"
              className={`${INPUT_BASE} text-start`}
            />
            <p id="email-drafts-hint" className={FIELD_HINT}>
              {t('settings.email.draftsFolderHint')}
            </p>
          </div>
        </div>
      </fieldset>
      </div>

      <div className="mt-5 border-t border-hairline pt-4">
      <fieldset className="min-w-0">
        <legend className={GROUP_LEGEND}>{t('settings.email.syncHeading')}</legend>
        <div className="flex flex-col gap-3">
          <label className="flex min-h-10 cursor-pointer items-center gap-2.5 text-[0.86em] text-foreground">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => update('enabled', e.target.checked)}
              className="h-4 w-4 accent-primary"
            />
            {t('settings.email.enabled')}
          </label>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="email-sync-interval" className={FIELD_LABEL}>
              {t('settings.email.syncInterval')}
            </label>
            <div className="flex items-center gap-2.5">
              <input
                id="email-sync-interval"
                type="number"
                min={0}
                max={1440}
                step={1}
                value={form.sync_interval_minutes ?? 5}
                onChange={(e) =>
                  update('sync_interval_minutes', Math.max(0, Number(e.target.value)))
                }
                className={`${INPUT_BASE} w-28`}
                disabled={!form.enabled}
              />
              <span className="text-[0.82em] text-muted-foreground">
                {t('settings.email.syncIntervalSuffix')}
              </span>
            </div>
          </div>
        </div>
      </fieldset>
      </div>

      {/* Actions: Save writes the form; Test and Sync use the saved account */}
      <div className="mt-5 border-t border-hairline pt-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            className={PRIMARY_PILL}
            onClick={handleSave}
            disabled={!canSave}
          >
            {saveMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t('common.save')}
          </button>
          {hasAccount && (
            <>
              <button
                type="button"
                className={OUTLINE_PILL}
                onClick={() => testMutation.mutate()}
                disabled={testMutation.isPending || savedActionsBlocked}
                aria-describedby="email-actions-hint"
              >
                {testMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plug className="h-3.5 w-3.5" strokeWidth={1.7} />
                )}
                {t('settings.email.test')}
              </button>
              <button
                type="button"
                className={OUTLINE_PILL}
                onClick={() => syncMutation.mutate()}
                disabled={!canSync}
                aria-describedby="email-actions-hint"
              >
                {syncMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.7} />
                )}
                {t('settings.email.syncNow')}
              </button>
            </>
          )}
        </div>
        {actionsHint && (
          <p
            id="email-actions-hint"
            aria-live="polite"
            className={`mt-2.5 text-[0.8em] ${isDirty ? 'font-medium text-warning' : 'text-muted-foreground'}`}
          >
            {actionsHint}
          </p>
        )}
      </div>

      {/* Linked employee sub-card */}
      {hasAccount && identity?.linked && (
        <div className="mt-5 rounded-lg border border-hairline bg-surface-raised p-4">
          <div className="flex items-center gap-3.5">
            <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-full">
              <DefaultAvatar />
              {identity.photo_url && (
                <img
                  src={identity.photo_url}
                  alt=""
                  className="absolute inset-0 h-full w-full object-cover"
                  onError={(e) => {
                    e.currentTarget.style.display = 'none'
                  }}
                />
              )}
            </div>
            <div className="flex min-w-0 flex-1 flex-col">
              <div className={FIELD_LABEL}>
                {t('settings.email.linkedHeading')}
              </div>
              <div className="text-[0.95em] font-semibold text-foreground">
                {(isAr ? identity.name_ar : identity.name_en) ?? identity.name_en}{' '}
                <span className="font-mono text-[0.78em] text-muted-foreground">
                  ({identity.employee_id})
                </span>
              </div>
              <div className="text-[0.82em] text-muted-foreground">
                {identity.position}
                {identity.role === 'admin' && (
                  <>
                    {' · '}
                    <span className="font-semibold text-primary">
                      {t('settings.email.adminBadge')}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Signature sub-card */}
      {hasAccount && (
        <div className="mt-5">
          <SignatureSection />
        </div>
      )}

      {/* Remove mailbox: kept apart from Save/Test/Sync */}
      {hasAccount && isAdmin && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-accent/30 px-4 py-3">
          <div className="min-w-0 flex-1">
            <h4 className="text-[0.86em] font-semibold text-foreground">
              {t('settings.email.remove')}
            </h4>
            <p className="mt-0.5 text-[0.8em] text-muted-foreground">
              {t('settings.email.removeHint')}
            </p>
          </div>
          <button
            type="button"
            className={DESTRUCTIVE_PILL}
            onClick={() => setDeleteConfirmOpen(true)}
            disabled={deleteMutation.isPending}
          >
            {deleteMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.7} />
            )}
            {t('settings.email.remove')}
          </button>
        </div>
      )}

      <ConfirmDialog
        open={deleteConfirmOpen}
        onOpenChange={setDeleteConfirmOpen}
        title={t('settings.email.confirmDelete')}
        description={t('settings.email.confirmDeleteDesc')}
        confirmLabel={t('settings.email.remove')}
        onConfirm={() => deleteMutation.mutate()}
        destructive
      />
    </section>
  )
}
