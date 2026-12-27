/**
 * SendToGroupPage — broadcast a message or attachment to one or more
 * WhatsApp groups via the OpenWA gateway.
 *
 * Capability-gated: messages.broadcast (enforced at the route level in App.tsx
 * via RequireCapability; also gates the nav item).
 *
 * Bilingual (AR/EN) via useTranslation(); logical CSS (ms-/me-, text-start);
 * dir="auto" on free-text inputs and the textarea.
 */

import { useRef, useState, useCallback } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'
import { AlertTriangle, MessageCircle, QrCode, Unlink } from 'lucide-react'

import { api, type AnnouncementOut, type GroupSendOut } from '@/lib/api'
import { isFinalError, isOutcomeUnknown } from '@/lib/smsDelivery'
import { useCapabilities } from '@/lib/useCapabilities'
import { useGatewayStatus, type GatewayState } from '@/lib/useGatewayStatus'
import { FileDropzone } from './FileDropzone'
import { GatewayConnectDialog } from './GatewayConnectDialog'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { RecordAnnouncePicker, type PickedBook } from './RecordAnnouncePicker'
import { SendConfirmDialog, type UnfulfilledAttachment } from './SendConfirmDialog'
import { EmployeeMentionField } from './EmployeeMentionField'
import { DirectEmployeesField, type DirectEmployee } from './DirectEmployeesField'
import { PhonePreview, WebChatWindow, type PreviewAttachment } from './MessagePreview'
import { applyMentions, type MentionTarget } from './mention'

type AttachMode = 'none' | 'book' | 'upload'

interface RecipientResult {
  ok: boolean
  error?: string | null
}

const maybeArrived = ({ ok, error }: RecipientResult): boolean =>
  !ok && isOutcomeUnknown({ status: 'failed', error })

/** The server counts a message that may have arrived as failed; staff see it apart. */
function ResultCounts({ result }: { result: AnnouncementOut }): React.JSX.Element {
  const { t } = useTranslation()
  const recipients: RecipientResult[] = [...result.results, ...(result.direct_results ?? [])]
  const unknown = recipients.filter(maybeArrived).length
  const failed = result.failed - unknown
  return (
    <div className="mb-3 flex gap-4 text-[0.88em] font-semibold">
      <span className="text-green-600">{t('sendToGroup.resultSent', { count: result.sent })}</span>
      {failed > 0 && <span className="text-destructive">{t('sendToGroup.resultFailed', { count: failed })}</span>}
      {unknown > 0 && <span className="text-destructive">{t('sendToGroup.resultUnknown', { count: unknown })}</span>}
    </div>
  )
}

/** Why a recipient shows ✗: a message that may have arrived is not called failed. */
function SendFailure({ error }: { error?: string | null }): React.JSX.Element {
  const { t } = useTranslation()
  const unknown = maybeArrived({ ok: false, error })
  return (
    <span className="text-muted-foreground" title={unknown ? undefined : (error ?? undefined)}>
      — {t(unknown ? 'notify.outcomeUnknown' : 'sendToGroup.groupSendFailed')}
    </span>
  )
}

export function SendToGroupPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const isAdmin = has('settings.edit')

  // QR connect dialog (admin only)
  const [qrOpen, setQrOpen] = useState(false)

  // Unlink confirm dialog + mutation (admin only)
  const qc = useQueryClient()
  const [unlinkOpen, setUnlinkOpen] = useState(false)
  const unlinkMut = useMutation({
    mutationFn: api.unlinkGateway,
    onSuccess: (res) => {
      if (res.ok) {
        toast.success(t('sendToGroup.unlinked'))
        void qc.invalidateQueries({ queryKey: ['gateway-status'] })
        void qc.invalidateQueries({ queryKey: ['announce-groups'] })
        setQrOpen(true) // switch-numbers flow: unlink → scan new QR
      } else {
        toast.error(t('sendToGroup.unlinkFailed'))
      }
    },
    onError: () => toast.error(t('sendToGroup.unlinkFailed')),
  })

  // Gateway status query — shared hook (staleTime 30s, capability-gated)
  const { data: gatewayData, isLoading: gatewayLoading } = useGatewayStatus()
  const gatewayState = (gatewayData?.state ?? 'disconnected') as GatewayState
  const isConnected = !gatewayLoading && gatewayState === 'connected'

  // Composer view: Normal (side phone preview) vs Extended (WA-Web surface)
  const [view, setView] = useState<'normal' | 'extended'>('normal')

  // Group selection + client-side search filter
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [groupQuery, setGroupQuery] = useState('')

  // Direct employee recipients (private-chat sends)
  const [directEmps, setDirectEmps] = useState<DirectEmployee[]>([])

  // Message + collected @mention targets
  const [message, setMessage] = useState('')
  const messageRef = useRef<HTMLTextAreaElement>(null)
  const [mentions, setMentions] = useState<MentionTarget[]>([])

  // Attachment
  const [attachMode, setAttachMode] = useState<AttachMode>('none')
  const fileRef = useRef<HTMLInputElement>(null)
  const [hasFile, setHasFile] = useState(false)
  const [fileName, setFileName] = useState<string | null>(null)
  const [fileSize, setFileSize] = useState<number | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const pickerTrigger = useRef<HTMLButtonElement>(null)
  const [pickedBook, setPickedBook] = useState<PickedBook | null>(null)

  // Confirmation dialog
  const [confirmOpen, setConfirmOpen] = useState(false)

  // Result
  const [result, setResult] = useState<AnnouncementOut | null>(null)

  // Load groups — only meaningful when connected; we still fire the query so
  // error state is available if needed.
  const {
    data: groups,
    isLoading: groupsLoading,
    isError: groupsError,
  } = useQuery({
    queryKey: ['announce-groups'],
    queryFn: api.listGroups,
  })

  // Show blocked banner when gateway isn't connected OR groups query errored
  const showBanner = (!gatewayLoading && gatewayState !== 'connected') || groupsError

  // Derived: is submit enabled?
  const hasGroup = selectedIds.size > 0
  const hasDirect = directEmps.length > 0
  const hasRecipient = hasGroup || hasDirect
  const hasContent =
    message.trim().length > 0 ||
    (attachMode === 'book' && pickedBook !== null) ||
    (attachMode === 'upload' && hasFile)
  const canSubmit = isConnected && hasRecipient && hasContent

  const unfulfilled: UnfulfilledAttachment =
    attachMode === 'upload' && !hasFile
      ? 'upload'
      : attachMode === 'book' && !pickedBook
        ? 'book'
        : null

  const sendMut = useMutation({
    onMutate: () => {
      setResult(null)
      return toast.loading(t('sendToGroup.sending'))
    },
    mutationFn: () => {
      const form = new FormData()
      for (const id of selectedIds) {
        form.append('group_ids', id)
      }
      for (const e of directEmps) {
        form.append('employee_ids', e.id)
      }
      const applied = applyMentions(message.trim(), mentions)
      if (applied.text) {
        form.append('text', applied.text)
      }
      for (const n of applied.numbers) {
        form.append('mentions', n)
      }
      if (attachMode === 'book' && pickedBook) {
        form.append('book_id', String(pickedBook.id))
        form.append('expected_document_id', String(pickedBook.documentId))
      }
      if (attachMode === 'upload' && fileRef.current?.files?.[0]) {
        form.append('file', fileRef.current.files[0])
      }
      return api.sendAnnouncement(form)
    },
    onSuccess: (data, _vars, toastId) => {
      setResult(data)
      toast.success(t('sendToGroup.sendComplete'), { id: toastId })
    },
    onError: (error, _vars, toastId) => {
      if ('status' in error && error.status === 409 && attachMode === 'book') {
        setPickedBook(null)
        void qc.invalidateQueries({ queryKey: ['announce-record-picker'] })
        toast.error(t('sendToGroup.recordChanged'), { id: toastId })
        return
      }
      toast.error(t(isFinalError(error) ? 'sendToGroup.sendError' : 'notify.outcomeUnknown'), { id: toastId })
    },
  })

  function toggleGroup(id: string): void {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  // Client-side, case-insensitive filter on group name.
  const filteredGroups = (groups ?? []).filter((g) =>
    g.name.toLowerCase().includes(groupQuery.trim().toLowerCase()),
  )
  const allFilteredSelected =
    filteredGroups.length > 0 && filteredGroups.every((g) => selectedIds.has(g.id))

  function toggleSelectAll(): void {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allFilteredSelected) {
        for (const g of filteredGroups) next.delete(g.id)
      } else {
        for (const g of filteredGroups) next.add(g.id)
      }
      return next
    })
  }

  const insertMention = useCallback((text: string, mention?: MentionTarget): void => {
    const el = messageRef.current
    setMessage((prev) => {
      if (!el) return prev ? `${prev} ${text}` : text
      const start = el.selectionStart ?? prev.length
      const end = el.selectionEnd ?? prev.length
      return prev.slice(0, start) + text + prev.slice(end)
    })
    if (mention) {
      // Dedupe by display name: "@Name" tokens are name-keyed, so two employees
      // sharing one localized display name would collide — first insert wins.
      setMentions((prev) =>
        prev.some((m) => m.name === mention.name) ? prev : [...prev, mention],
      )
    }
  }, [])

  // Removing a chip strips the "@Name" token from the text and forgets the target.
  const removeMention = useCallback((target: MentionTarget): void => {
    setMessage((prev) =>
      prev.split(`@${target.name} `).join('').split(`@${target.name}`).join(''),
    )
    setMentions((prev) => prev.filter((m) => m.name !== target.name))
  }, [])

  // Mentions whose "@Name" token still appears in the message drive the chips
  // and the preview highlighting.
  const activeMentions = mentions.filter((m) => message.includes(`@${m.name}`))
  const activeMentionNames = activeMentions.map((m) => m.name)

  const previewAttachment: PreviewAttachment | null =
    attachMode === 'book' && pickedBook
      ? { title: pickedBook.ref, subtitle: pickedBook.subject }
      : attachMode === 'upload' && hasFile
        ? { title: fileName ?? 'file' }
        : null

  const firstDirectName = directEmps.length > 0
    ? ((i18n.language.startsWith('ar') ? directEmps[0].name_ar : directEmps[0].name_en) ?? directEmps[0].id)
    : null
  const previewChatName =
    (groups ?? []).find((g) => selectedIds.has(g.id))?.name ?? firstDirectName

  const handleFileChange = useCallback(() => {
    const f = fileRef.current?.files?.[0] ?? null
    setHasFile(f !== null)
    setFileName(f?.name ?? null)
    setFileSize(f?.size ?? null)
  }, [])

  const handleFileClear = useCallback(() => {
    if (fileRef.current) fileRef.current.value = ''
    setHasFile(false)
    setFileName(null)
    setFileSize(null)
  }, [])

  function handleSubmit(e: React.FormEvent): void {
    e.preventDefault()
    if (!canSubmit) return
    setConfirmOpen(true)
  }

  /** Derive the per-state banner message key. */
  function bannerMessageKey(): string {
    // Check genuine gateway failure states first.
    switch (gatewayState) {
      case 'disabled':
        return 'sendToGroup.gatewayDisabled'
      case 'unreachable':
        return 'sendToGroup.gatewayUnreachable'
      case 'disconnected':
        return 'sendToGroup.gatewayDisconnected'
    }
    // Gateway is connected (or still loading) but the groups fetch failed —
    // that's a network/API error, not a WhatsApp connectivity issue.
    if (groupsError) return 'sendToGroup.groupsLoadError'
    return 'sendToGroup.gatewayDisconnected'
  }

  return (
    // The shell's <main> is a flex container with overflow-hidden: the page must
    // stretch (flex-1) and own its scrolling (overflow-auto), like every other
    // page root — otherwise it content-sizes and the bottom gets clipped.
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[1360px] px-3 py-4 sm:px-6 sm:py-6">
      {/* Page header */}
      <div className="mb-6">
        <h1 className="text-[1.3em] font-bold text-foreground">{t('sendToGroup.title')}</h1>
        <p className="mt-0.5 text-[0.88em] text-muted-foreground">{t('sendToGroup.subtitle')}</p>
      </div>

      {/* ── Connected status row (admin only) ── */}
      {isConnected && isAdmin && (
        <div className="mb-4 flex flex-wrap items-center gap-3 border-b border-hairline pb-3">
          <span className="inline-flex items-center gap-2 text-sm font-medium text-success">
            <span className="h-2 w-2 rounded-full bg-success" aria-hidden />
            {t('sendToGroup.connectedTitle')}
          </span>
          <div className="ms-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => setQrOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-[0.82em] font-medium text-foreground hover:bg-surface-tinted"
            >
              <QrCode className="h-3.5 w-3.5" aria-hidden />
              {t('sendToGroup.rescanQr')}
            </button>
            <button
              type="button"
              onClick={() => setUnlinkOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-md border border-accent/40 px-3 py-1.5 text-[0.82em] font-medium text-accent hover:bg-accent/10"
            >
              <Unlink className="h-3.5 w-3.5" aria-hidden />
              {t('sendToGroup.unlink')}
            </button>
          </div>
        </div>
      )}

      {/* ── Blocked banner ── */}
      {showBanner && (
        <div
          role="alert"
          className="mb-4 flex flex-col gap-3 rounded-lg bg-warning-soft px-4 py-4 text-foreground"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle
              className="mt-0.5 h-5 w-5 shrink-0 text-warning"
              aria-hidden
            />
            <div className="space-y-1">
              <p className="text-[0.9em] font-semibold" dir="auto">
                {t('sendToGroup.blockedTitle')}
              </p>
              <p className="text-[0.85em]" dir="auto">
                {t(bannerMessageKey())}
              </p>
              <p className="text-sm text-foreground" dir="auto">
                {t('sendToGroup.blockedGroupsHint')}
              </p>
            </div>
          </div>

          {/* Reconnect / ask-admin area — only for disconnected state (QR won't fix a groups-fetch error) */}
          {gatewayState === 'disconnected' && (
            <div className="ms-8">
              {isAdmin ? (
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-hover pointer-coarse:min-h-11"
                  onClick={() => setQrOpen(true)}
                >
                  <MessageCircle className="h-3.5 w-3.5" aria-hidden />
                  {t('sendToGroup.reconnect')}
                </button>
              ) : (
                <p className="text-sm text-foreground" dir="auto">
                  {t('sendToGroup.askAdmin')}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      <form onSubmit={handleSubmit}>
        <div
          className={`grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(260px,300px)_minmax(0,1fr)] ${
            view === 'extended'
              ? ''
              : 'xl:grid-cols-[minmax(280px,320px)_minmax(0,1fr)_320px]'
          }`}
        >
          <aside className="min-w-0 divide-y divide-hairline rounded-lg border border-hairline bg-surface">
            <div className="p-4">
              <div className="mb-3 flex items-center justify-between gap-2">
                <p className="text-[0.9em] font-semibold text-foreground">
                  {t('sendToGroup.recipients')}
                </p>
                {groups && groups.length > 0 && (
                  <span className="rounded-full bg-surface-tinted px-2 py-0.5 text-[0.72em] font-medium text-muted-foreground">
                    {t('sendToGroup.groupsAvailable', { count: groups.length })}
                  </span>
                )}
              </div>

              {gatewayLoading || groupsLoading ? (
                <p className="text-[0.85em] text-muted-foreground" dir="auto">
                  {t('sendToGroup.statusChecking')}
                </p>
              ) : showBanner ? null : groups && groups.length === 0 ? (
                <p
                  className="rounded-lg border border-border bg-surface/60 px-4 py-3 text-[0.85em] text-muted-foreground"
                  dir="auto"
                >
                  {t('sendToGroup.noGroupsForNumber')}
                </p>
              ) : (
                <>
                  <input
                    type="text"
                    value={groupQuery}
                    onChange={(e) => setGroupQuery(e.target.value)}
                    placeholder={t('sendToGroup.searchGroups')}
                    aria-label={t('sendToGroup.searchGroups')}
                    dir="auto"
                    className="mb-2 h-9 w-full rounded-md border border-border bg-surface px-3 text-[0.85em] text-foreground placeholder:text-faint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                  />

                  <label className="mb-2 flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 hover:bg-surface-tinted">
                    <input
                      type="checkbox"
                      checked={allFilteredSelected}
                      onChange={toggleSelectAll}
                      className="h-4 w-4 accent-primary"
                    />
                    <span className="text-[0.8em] font-medium text-muted-foreground">
                      {t('sendToGroup.selectAll')}
                    </span>
                  </label>

                  <ul className="max-h-[min(36dvh,22rem)] divide-y divide-hairline overflow-y-auto">
                    {filteredGroups.map((g) => {
                      const checked = selectedIds.has(g.id)
                      return (
                        <li key={g.id}>
                          <label className="flex min-h-11 cursor-pointer items-center gap-2.5 px-2.5 py-2 hover:bg-surface-tinted has-checked:bg-primary-soft">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleGroup(g.id)}
                              className="h-4 w-4 accent-primary"
                            />
                            <span className="min-w-0 text-sm text-foreground [overflow-wrap:anywhere]" dir="auto">
                              {g.name}
                            </span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                </>
              )}
            </div>

            <DirectEmployeesField
              selected={directEmps}
              onAdd={(e) => setDirectEmps((prev) => (prev.some((p) => p.id === e.id) ? prev : [...prev, e]))}
              onRemove={(id) => setDirectEmps((prev) => prev.filter((p) => p.id !== id))}
            />

          </aside>

          {/* ── Column 2: Composer ── */}
          <div className="min-w-0 rounded-lg border border-hairline bg-surface p-4 sm:p-5">
            {/* Header: message label + Normal/Extended view switch */}
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <p className="text-[0.9em] font-semibold text-foreground">
                {t('sendToGroup.message')}
              </p>
              <div className="inline-flex rounded-md bg-surface-tinted p-1">
                {(['normal', 'extended'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={view === v}
                    onClick={() => setView(v)}
                    className={`rounded px-2.5 py-1.5 text-xs font-semibold transition-colors pointer-coarse:min-h-11 motion-reduce:transition-none ${
                      view === v
                        ? 'bg-surface text-primary'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {t(v === 'normal' ? 'sendToGroup.viewNormal' : 'sendToGroup.viewExtended')}
                  </button>
                ))}
              </div>
            </div>

            {/* Collapsible WA-Web preview zone (Extended only) */}
            <div
              className={`overflow-hidden transition-[height,opacity] duration-500 motion-reduce:transition-none ${
                view === 'extended' ? 'h-[min(54vh,480px)] opacity-100' : 'h-0 opacity-0'
              }`}
            >
              <WebChatWindow
                groupName={previewChatName}
                text={message}
                mentionNames={activeMentionNames}
                attachment={previewAttachment}
              />
            </div>

            {/* Textarea — plain (Normal) or wrapped in a WA-Web composer bar (Extended) */}
            <div
              className={
                view === 'extended'
                  ? 'flex items-center gap-2.5 rounded-b-xl border border-t-0 border-border bg-[var(--wa-web-bar)] px-3 py-2'
                  : ''
              }
            >
              <span aria-hidden className={view === 'extended' ? 'text-[1.1em]' : 'hidden'}>
                😊
              </span>
              <span aria-hidden className={view === 'extended' ? 'text-[1.1em]' : 'hidden'}>
                📎
              </span>
              <textarea
                ref={messageRef}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                aria-label={t('sendToGroup.message')}
                placeholder={t('sendToGroup.messagePlaceholder')}
                dir="auto"
                className={`w-full border border-border bg-surface px-3 py-2 text-[0.88em] text-foreground placeholder:text-faint transition-[height] duration-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 motion-reduce:transition-none ${
                  view === 'extended' ? 'h-[52px] rounded-lg' : 'h-[200px] rounded-md'
                }`}
              />
              <span aria-hidden className={view === 'extended' ? 'text-[1.1em]' : 'hidden'}>
                🎤
              </span>
            </div>

            {/* Active mention chips — visible, one-tap removable */}
            {activeMentions.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {activeMentions.map((m) => (
                  <span
                    key={m.name}
                    data-testid="mention-chip"
                    className="inline-flex items-center gap-1 rounded-full bg-[var(--wa-mention)]/10 py-0.5 pe-1 ps-2.5 text-[0.78em] font-semibold text-[var(--wa-mention)]"
                  >
                    <span dir="auto">@{m.name}</span>
                    <button
                      type="button"
                      aria-label={t('sendToGroup.mention.remove', { name: m.name })}
                      onClick={() => removeMention(m)}
                      className="grid h-4 w-4 place-items-center rounded-full text-[1.1em] leading-none hover:bg-[var(--wa-mention)]/20"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}

            <EmployeeMentionField onInsert={insertMention} />

            {/* Attachment section */}
            <fieldset className="mt-4 min-w-0">
              <legend className="mb-2 text-sm font-semibold text-foreground">{t('sendToGroup.attachment')}</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {(['none', 'book', 'upload'] as const).map((mode) => (
                  <label
                    key={mode}
                    className="flex cursor-pointer items-center gap-2 text-sm text-foreground pointer-coarse:min-h-11"
                  >
                    <input
                      type="radio"
                      name="attachMode"
                      value={mode}
                      checked={attachMode === mode}
                      onChange={() => {
                        if (attachMode === 'upload' && mode !== 'upload') handleFileClear()
                        setAttachMode(mode)
                      }}
                      className="accent-primary"
                    />
                    {mode === 'none'
                      ? t('sendToGroup.attachNone')
                      : mode === 'book'
                        ? t('sendToGroup.attachBook')
                        : t('sendToGroup.attachUpload')}
                  </label>
                ))}
              </div>

              {attachMode === 'book' && (
                <div className="mt-3">
                  {pickedBook ? (
                    <div className="flex flex-wrap items-center gap-3 rounded-md bg-surface-tinted px-3 py-2">
                      <div className="min-w-0 flex-[1_1_10rem]">
                        <p className="truncate text-[0.85em] font-medium text-foreground" dir="auto">
                          {pickedBook.ref}
                        </p>
                        <p className="truncate text-[0.78em] text-muted-foreground" dir="auto">
                          {pickedBook.subject}
                        </p>
                      </div>
                      <div className="ms-auto flex gap-2">
                        <button
                          type="button"
                          ref={pickerTrigger}
                          onClick={() => setPickerOpen(true)}
                          className="rounded-md border border-border px-3 py-1.5 text-[0.8em] font-medium text-foreground hover:bg-surface-tinted"
                        >
                          {t('sendToGroup.picker.change')}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setPickedBook(null)
                          }}
                          className="rounded-md border border-accent/40 px-3 py-1.5 text-[0.8em] font-medium text-accent hover:bg-accent/10"
                        >
                          {t('sendToGroup.picker.clear')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setPickerOpen(true)}
                      className="rounded-md border border-border px-4 py-2 text-[0.85em] font-medium text-foreground hover:bg-surface-tinted"
                    >
                      {t('sendToGroup.picker.choose')}
                    </button>
                  )}
                </div>
              )}

              {attachMode === 'upload' && (
                <FileDropzone
                  fileRef={fileRef}
                  hasFile={hasFile}
                  fileName={fileName}
                  fileSize={fileSize}
                  onFileChange={handleFileChange}
                  onClear={handleFileClear}
                />
              )}
            </fieldset>

            {/* Keep the actual audience next to the action, even on phones. */}
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-4">
              <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm font-medium tabular-nums">
                <span>{t('sendToGroup.reach.groups', { count: selectedIds.size })}</span>
                <span>{t('sendToGroup.confirmSend.directPill', { count: directEmps.length })}</span>
              </div>
              <button
                type="submit"
                disabled={!canSubmit || sendMut.isPending}
                className="rounded-md bg-primary px-5 py-2 text-[0.9em] font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:opacity-50 pointer-coarse:min-h-[44px]"
              >
                {sendMut.isPending ? t('sendToGroup.sending') : t('sendToGroup.send')}
              </button>
            </div>

            {/* Validation hints */}
            {!showBanner && !hasRecipient && !sendMut.isPending && (
              <p className="mt-2 text-[0.8em] text-muted-foreground">{t('sendToGroup.pickGroup')}</p>
            )}
            {!showBanner && hasRecipient && !hasContent && !sendMut.isPending && (
              <p className="mt-2 text-[0.8em] text-muted-foreground">
                {t('sendToGroup.needContent')}
              </p>
            )}
            {!showBanner && !hasGroup && hasDirect && (
              <p className="mt-2 text-[0.8em] font-medium text-primary">
                {t('sendToGroup.direct.hintPrivate', { count: directEmps.length })}
              </p>
            )}
            {!showBanner && hasGroup && hasDirect && (
              <p className="mt-2 text-[0.8em] text-muted-foreground">
                {t('sendToGroup.direct.hintMixed', { groups: selectedIds.size, employees: directEmps.length })}
              </p>
            )}
          </div>

          {/* ── Column 3: Live phone preview ── */}
          <div
            data-testid="phone-column"
            className={`min-w-0 overflow-hidden transition-all duration-400 motion-reduce:transition-none ${
              view === 'extended'
                ? 'pointer-events-none hidden'
                : 'lg:col-start-2 xl:col-start-3'
            }`}
          >
            {/* Pill centered above the phone; long hint tucked below it —
                matches the approved mockup instead of a cramped inline row. */}
            <div className="mb-2.5 flex justify-center">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden />
                {t('sendToGroup.preview.live')}
              </span>
            </div>
            <PhonePreview
              groupName={previewChatName}
              text={message}
              mentionNames={activeMentionNames}
              attachment={previewAttachment}
            />
            <p className="mx-auto mt-2.5 max-w-[260px] text-center text-[0.72em] leading-relaxed text-muted-foreground">
              {t('sendToGroup.preview.firstGroup')}
            </p>
          </div>
        </div>
      </form>

      {/* QR connect dialog (admin only) */}
      <GatewayConnectDialog open={qrOpen} onOpenChange={setQrOpen} />

      <RecordAnnouncePicker
        open={pickerOpen}
        returnFocusRef={pickerTrigger}
        onClose={() => setPickerOpen(false)}
        onPick={(b) => {
          setPickedBook(b)
          setPickerOpen(false)
        }}
      />

      <SendConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        sending={sendMut.isPending}
        onConfirm={() => {
          if (sendMut.isPending) return
          setConfirmOpen(false)
          sendMut.mutate()
        }}
        text={message.trim()}
        chatName={previewChatName}
        mentionNames={activeMentionNames}
        attachment={previewAttachment}
        unfulfilled={unfulfilled}
        groupCount={selectedIds.size}
        directCount={directEmps.length}
      />

      {/* Unlink confirm dialog (admin only) */}
      <ConfirmDialog
        open={unlinkOpen}
        onOpenChange={setUnlinkOpen}
        title={t('sendToGroup.unlinkTitle')}
        description={t('sendToGroup.unlinkDesc')}
        confirmLabel={t('sendToGroup.unlinkConfirm')}
        onConfirm={() => unlinkMut.mutate()}
        destructive
      />

      {/* Result panel */}
      {result && (
        <div className="mt-8 rounded-lg border border-border bg-surface p-4">
          <ResultCounts result={result} />
          <ul className="space-y-1">
            {result.results.map((row: GroupSendOut) => (
              <li
                key={row.group_id}
                className="flex items-center gap-2 text-[0.82em]"
              >
                <span
                  className={row.ok ? 'text-green-600' : 'text-destructive'}
                  aria-hidden
                >
                  {row.ok ? '✓' : '✗'}
                </span>
                <span dir="auto" className="text-foreground">
                  {row.group_name}
                </span>
                {!row.ok && <SendFailure error={row.error} />}
              </li>
            ))}
          </ul>
          {(result.direct_results ?? []).length > 0 && (
            <ul className="mt-2 space-y-1 border-t border-border pt-2">
              {(result.direct_results ?? []).map((row) => (
                <li key={row.employee_id} className="flex items-center gap-2 text-[0.82em]">
                  <span className={row.ok ? 'text-green-600' : 'text-destructive'} aria-hidden>
                    {row.ok ? '✓' : '✗'}
                  </span>
                  <span dir="ltr" className="font-mono text-muted-foreground">{row.employee_id}</span>
                  <span dir="auto" className="text-foreground">{row.employee_name}</span>
                  <span className="rounded-full bg-surface-tinted px-2 py-0.5 text-[0.72em] text-muted-foreground">
                    {t('sendToGroup.direct.tag')}
                  </span>
                  {row.ok && row.fell_back && (
                    <span className="text-muted-foreground">{t('sendToGroup.direct.fellBack')}</span>
                  )}
                  {!row.ok && <SendFailure error={row.error} />}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      </div>
    </div>
  )
}
