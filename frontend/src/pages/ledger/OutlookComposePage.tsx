/**
 * OutlookComposePage — the ledger's full-page compose surface. It never sends:
 * it hands the message to the operator's real Outlook and records a pending
 * ledger row that the 5-minute Sent-folder sync later confirms.
 *
 * Two modes, always explicit (never a hidden default):
 *   draft   POST /email/handoff (mode=draft) → the backend IMAP-APPENDs a full
 *           MIME draft (HTML, signature, attachments) into the user's Drafts
 *           folder. The operator opens Outlook and presses Send.
 *   mailto  the pending row is still written, then the browser navigates to a
 *           `mailto:` URL so Outlook opens immediately. Plain text, no
 *           attachments, capped at MAILTO_MAX characters.
 *
 * Adaptive: attachments (including reference PDFs) force draft; an over-long
 * mailto URL forces draft; no configured mailbox leaves mailto as the only
 * option. Every switch is announced inline — the radios are never silently
 * overridden without a visible reason.
 *
 * Layout: the shell swaps its mailbox for this page while `?action=compose` is
 * open. The message (recipients, subject, references, editor) owns the main
 * column; how it reaches Outlook (mailbox, mode, signature) and what travels
 * with it (attachments, each openable before handoff) sit in a side column
 * that stacks under the message on narrow screens.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useForm, FormProvider, Controller } from 'react-hook-form'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useBlocker } from 'react-router-dom'
import { toast } from '@/lib/toast'
import { ArrowLeft, Check, Eye, Loader2, Paperclip, Plus, Send, X } from 'lucide-react'

import { api, ApiError, apiErrorMessage, request } from '@/lib/api'
import type { EmployeeLookupItem, LedgerEntryRead } from '@/lib/api'
import { cn } from '@/lib/utils'
import { base64PdfToFile, desiredRefPdfDocIds, mergeFiles } from '@/lib/refPdfAttachments'
import { useIdentity } from '@/lib/useIdentity'
import { useIsMobile } from '@/lib/useIsMobile'
import { pickEmployeeName } from '@/lib/employeeName'
import { pushRecentRecipient, recordRecipientsForForm } from '@/lib/recentRecipients'
import { clearBasket } from '@/lib/emailBasket'
import { saveTableLanguage, swapLetterTable, type TableLanguage } from '@/lib/basketEmail'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { RecipientChipsInput } from '@/components/ledger/RecipientChipsInput'
import { RecipientListsMenu } from '@/components/ledger/RecipientListsMenu'
import { ReferencePicker, type ComposeReference } from '@/components/ledger/ReferencePicker'
import { UnifiedPreview, type PreviewFile } from '@/components/ledger/UnifiedPreview'
import { previewKind } from '@/components/ledger/previewFormats'
import { RichEditor } from '@/components/ui/rich-editor'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogAction,
  AlertDialogCancel,
} from '@/components/ui/alert-dialog'
import {
  browserNavigation,
  buildMailtoUrl,
  htmlToPlainText,
  MAILTO_MAX,
  QUOTE_ATTR,
  stripQuote,
} from './outlookHandoffUtils'

/** Handoff mechanism. Not the compose mode (`new`/`reply`/…). */
export type HandoffMode = 'draft' | 'mailto'


/** Attachment guard — the draft is APPENDed over IMAP, same ballpark as SMTP. */
const MAX_ATTACHMENTS_BYTES = 20 * 1024 * 1024

const SIGNATURE_MARKER = '<!-- gssg-signature -->'

const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

type ComposeMode = 'new' | 'reply' | 'replyall' | 'forward'

export interface OutlookComposePrefill {
  to?: string[]
  cc?: string[]
  subject?: string
  bodyHtml?: string
  references?: ComposeReference[]
  attachRefPdf?: boolean
  basketKey?: string
  /** Basket letters whose table the operator may show in Arabic or English. */
  tableLanguage?: TableLanguage
  tableVariants?: Record<TableLanguage, string>
}

interface OutlookComposePageProps {
  mode: ComposeMode
  source?: LedgerEntryRead
  prefill?: OutlookComposePrefill
  onClose: (proceed?: () => void) => void
  onHandedOff: (entryId: number) => void
}

interface FormValues {
  to: string[]
  cc: string[]
  subject: string
  body: string
}

// ─── pure helpers ────────────────────────────────────────────────────────────

function extractAddress(counterparty: string): string {
  const m = counterparty.match(/<([^>]+)>/)
  if (m) return m[1].trim()
  if (EMAIL_LIKE.test(counterparty.trim())) return counterparty.trim()
  return ''
}

/** Dedupe case-insensitively and drop the operator's own address. */
function withoutSelf(addresses: string[], self: string | undefined): string[] {
  const me = self?.trim().toLowerCase()
  const seen = new Set<string>()
  const out: string[] = []
  for (const addr of addresses) {
    const key = addr.trim().toLowerCase()
    if (!key || key === me || seen.has(key)) continue
    seen.add(key)
    out.push(addr.trim())
  }
  return out
}

/** Drop a legacy auto-inserted signature block so replies don't stack them. */
function stripSignatureBlock(html: string): string {
  if (!html.includes('data-gssg-signature') && !html.includes(SIGNATURE_MARKER)) return html
  const doc = new DOMParser().parseFromString(html, 'text/html')
  doc.querySelector('[data-gssg-signature]')?.remove()
  return doc.body.innerHTML.split(SIGNATURE_MARKER).join('')
}

/** The quoted original, tagged so `stripQuote` can find it again. */
function quoteOriginal(
  entry: LedgerEntryRead,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const header = t('ledger.composeQuoteHeader', {
    when: entry.entry_date,
    from: entry.counterparty,
    defaultValue: 'On {{when}}, {{from}} wrote:',
  })
  return (
    `<br><br><div ${QUOTE_ATTR} style="border-inline-start:3px solid #ccc;padding-inline-start:12px;margin-top:12px;color:#555;">` +
    `<div style="margin-bottom:6px;font-size:0.85em;">${header}</div>` +
    stripSignatureBlock(entry.notes_html ?? '') +
    `</div>`
  )
}


function prefixOnce(subject: string, prefix: string): string {
  return subject.match(/^\s*(re|fwd?|fw|رد|توجيه):/i) ? subject : `${prefix} ${subject}`
}


function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`
  return `${(b / 1024 / 1024).toFixed(1)} MB`
}


function refTokenLine(ref: ComposeReference, label: string): string {
  return `<div data-gssg-ref="${ref.kind}:${ref.id}">${label}: ${ref.token}</div>`
}

function stripRefToken(body: string, ref: ComposeReference): string {
  return body.replace(
    new RegExp(`<div data-gssg-ref="${ref.kind}:${ref.id}">[^<]*</div>`, 'g'),
    '',
  )
}

function tagToMessageId(tags: string[]): string | null {
  const tag = tags.find((x) => x.startsWith('msgid:'))
  return tag ? `<${tag.slice('msgid:'.length)}>` : null
}

// ─── component ───────────────────────────────────────────────────────────────

export function OutlookComposePage({
  mode,
  source,
  prefill,
  onClose,
  onHandedOff,
}: OutlookComposePageProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const { identity } = useIdentity()
  const isMobile = useIsMobile()
  const selfAddress = identity?.email ?? undefined

  const initial: FormValues = useMemo(() => {
    if (mode === 'reply' && source) {
      const addr = extractAddress(source.counterparty)
      return {
        to: addr ? [addr] : [],
        cc: [],
        subject: prefixOnce(source.subject, 'RE:'),
        body: quoteOriginal(source, t),
      }
    }
    if (mode === 'replyall' && source) {
      const sender = extractAddress(source.counterparty)
      return {
        to: withoutSelf(
          [...(sender ? [sender] : []), ...(source.to_recipients ?? []).map((a) => a.address)],
          selfAddress,
        ),
        cc: withoutSelf((source.cc_recipients ?? []).map((a) => a.address), selfAddress),
        subject: prefixOnce(source.subject, 'RE:'),
        body: quoteOriginal(source, t),
      }
    }
    if (mode === 'forward' && source) {
      return {
        to: [],
        cc: [],
        subject: prefixOnce(source.subject, 'FW:'),
        body: quoteOriginal(source, t),
      }
    }
    return {
      to: prefill?.to ?? [],
      cc: prefill?.cc ?? [],
      subject: prefill?.subject ?? '',
      body: prefill?.bodyHtml ?? '',
    }
    // `t` is stable per language; the prefill/source pair is fixed for the life
    // of one page (the shell mounts a new one per compose).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const methods = useForm<FormValues>({ defaultValues: initial })
  const {
    control,
    register,
    handleSubmit,
    formState: { errors },
    setValue,
    getValues,
    watch,
  } = methods

  const [files, setFiles] = useState<File[]>([])
  const [previewFile, setPreviewFile] = useState<File | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [useSignature, setUseSignature] = useState(true)
  const [showCc, setShowCc] = useState<boolean>(initial.cc.length > 0)
  const [chosenMode, setChosenMode] = useState<HandoffMode>('draft')
  const [discardOpen, setDiscardOpen] = useState(false)
  const leaving = useRef(false)
  const ccRevealedByUser = useRef(false)
  const ccRowRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLElement>(null)

  // ── recipient autocomplete ────────────────────────────────────────────────
  const contactsQuery = useQuery({
    queryKey: ['ledger-contacts'],
    queryFn: () => api.listLedgerContacts(),
    staleTime: 60_000,
  })
  const contacts = contactsQuery.data ?? []

  const [empQuery, setEmpQuery] = useState('')
  const debounceRef = useRef<number | null>(null)
  const requestEmployees = useCallback((q: string) => {
    const trimmed = q.trim()
    if (trimmed.length === 0) return
    if (debounceRef.current != null) window.clearTimeout(debounceRef.current)
    debounceRef.current = window.setTimeout(() => setEmpQuery(trimmed), 200)
  }, [])
  const employeesQuery = useQuery({
    queryKey: ['compose-employees', empQuery],
    queryFn: () => api.lookupEmployees({ q: empQuery, limit: 6 }),
    enabled: empQuery.length > 0,
    staleTime: 30_000,
  })
  const employeeResults = useMemo(
    () => employeesQuery.data?.items ?? [],
    [employeesQuery.data],
  )
  const employeeLookup = useCallback(
    (q: string): EmployeeLookupItem[] => {
      requestEmployees(q)
      return q.trim().length === 0 ? [] : employeeResults
    },
    [requestEmployees, employeeResults],
  )

  // ── references + their PDFs ───────────────────────────────────────────────
  const [references, setReferences] = useState<ComposeReference[]>(prefill?.references ?? [])
  const [refPickerOpen, setRefPickerOpen] = useState(false)
  const [attachRefPdf, setAttachRefPdf] = useState(prefill?.attachRefPdf ?? true)
  const [refPdfFiles, setRefPdfFiles] = useState<Map<number, File>>(new Map())
  const refPdfInFlight = useRef<Set<number>>(new Set())
  const addRefBtnRef = useRef<HTMLButtonElement>(null)

  // ── letter table language (basket letters that offer Arabic / English) ────
  const tableVariants = prefill?.tableVariants
  const [tableLanguage, setTableLanguage] = useState<TableLanguage>(prefill?.tableLanguage ?? 'ar')
  const editedTableCells = useRef<Set<string>>(new Set())
  const switchTableLanguage = (lang: TableLanguage): void => {
    if (!tableVariants || lang === tableLanguage) return
    const result = swapLetterTable(
      getValues('body') ?? '', tableVariants[tableLanguage], tableVariants[lang], editedTableCells.current,
    )
    editedTableCells.current = result.edited
    setValue('body', result.html, { shouldDirty: true })
    setTableLanguage(lang)
    saveTableLanguage(lang)
  }

  const refLabel = t('ledger.outlook.ref.label', { defaultValue: 'Ref' })

  const addReference = useCallback(
    (ref: ComposeReference) => {
      let added = false
      setReferences((prev) => {
        if (prev.some((r) => r.kind === ref.kind && r.id === ref.id)) return prev
        added = true
        return [...prev, ref]
      })
      if (added) {
        const current = getValues('body') ?? ''
        setValue('body', `${current}${refTokenLine(ref, refLabel)}`, { shouldDirty: true })
      }
    },
    [getValues, setValue, refLabel],
  )

  const removeReference = useCallback(
    (ref: ComposeReference) => {
      setReferences((prev) => prev.filter((r) => !(r.kind === ref.kind && r.id === ref.id)))
      setValue('body', stripRefToken(getValues('body') ?? '', ref), { shouldDirty: true })
    },
    [getValues, setValue],
  )

  // Book reference → its PDF, fetched client-side. The backend never resolves
  // book PDFs: it only stores what this page uploads. (Ported in spirit from
  // the retired composer, including the base64 IDM bypass.)
  useEffect(() => {
    const desired = desiredRefPdfDocIds(references, attachRefPdf)
    const desiredSet = new Set(desired)

    setRefPdfFiles((prev) => {
      let changed = false
      const next = new Map(prev)
      for (const id of [...next.keys()]) {
        if (!desiredSet.has(id)) {
          next.delete(id)
          changed = true
        }
      }
      return changed ? next : prev
    })
    for (const id of [...refPdfInFlight.current]) {
      if (!desiredSet.has(id)) refPdfInFlight.current.delete(id)
    }

    for (const id of desired) {
      if (refPdfFiles.has(id) || refPdfInFlight.current.has(id)) continue
      refPdfInFlight.current.add(id)
      const ref = references.find((r) => r.kind === 'book' && r.docId === id)
      const fileName =
        ref && ref.kind === 'book' && ref.fileName ? ref.fileName : `reference-${id}.pdf`
      void (async () => {
        try {
          const res = await fetch(`${api.documentDownloadUrl(id, 'pdf')}&encoding=base64`, {
            credentials: 'same-origin',
          })
          if (!res.ok) return
          const file = base64PdfToFile(await res.text(), fileName)
          setRefPdfFiles((prev) => new Map(prev).set(id, file))
        } catch {
          // A companion PDF must never block the handoff.
        } finally {
          refPdfInFlight.current.delete(id)
        }
      })()
    }
  }, [references, attachRefPdf, refPdfFiles])

  const refPdfList = useMemo(() => [...refPdfFiles.values()], [refPdfFiles])
  const allFiles = useMemo(() => mergeFiles(files, refPdfList), [files, refPdfList])

  const handlePickEmployee = useCallback(
    (emp: EmployeeLookupItem) => {
      addReference({
        kind: 'employee',
        id: emp.id,
        label: pickEmployeeName(emp, i18n.language),
        token: emp.id,
      })
    },
    [addReference, i18n.language],
  )

  // ── mode availability ─────────────────────────────────────────────────────
  // A draft is an IMAP APPEND, so it needs the operator's configured mailbox.
  const accountQuery = useQuery({
    queryKey: ['email-account'],
    queryFn: () => api.getEmailAccount(),
    staleTime: 60_000,
  })
  const draftAvailable = Boolean(accountQuery.data?.enabled)

  // Reply-all builds its recipient set at mount, from the source thread, before
  // `getEmailAccount` has resolved — so the mailbox this reply will be sent
  // FROM can still be sitting in To or Cc. Prune it once, as soon as the
  // address is known. Only that one address is removed, case-insensitively, so
  // anything the operator typed in the meantime survives.
  const accountEmail = accountQuery.data?.email
  const prunedSelf = useRef(false)
  useEffect(() => {
    if (mode !== 'replyall' || prunedSelf.current) return
    const me = accountEmail?.trim().toLowerCase()
    if (!me) return
    prunedSelf.current = true
    for (const field of ['to', 'cc'] as const) {
      const current = getValues(field) ?? []
      const next = current.filter((address) => address.trim().toLowerCase() !== me)
      if (next.length !== current.length) {
        setValue(field, next, { shouldDirty: false })
      }
    }
  }, [mode, accountEmail, getValues, setValue])

  const watchedTo = watch('to') ?? []
  const watchedCc = watch('cc') ?? []
  const watchedSubject = watch('subject') ?? ''
  const watchedBody = watch('body') ?? ''

  const mailtoUrl = useMemo(
    () =>
      buildMailtoUrl(
        watchedTo.filter(Boolean),
        watchedCc.filter(Boolean),
        watchedSubject,
        htmlToPlainText(stripQuote(watchedBody)),
      ),
    [watchedTo, watchedCc, watchedSubject, watchedBody],
  )

  const hasAttachments = allFiles.length > 0
  const mailtoTooLong = mailtoUrl.length > MAILTO_MAX
  const forcedDraftReason: 'attachments' | 'length' | null = hasAttachments
    ? 'attachments'
    : mailtoTooLong
      ? 'length'
      : null

  // Resolution order: no mailbox beats everything (a draft is impossible), then
  // the forcing rules, then whatever the operator picked.
  const effectiveMode: HandoffMode = !draftAvailable
    ? 'mailto'
    : forcedDraftReason
      ? 'draft'
      : chosenMode

  // The page replaces the mailbox, so put the caret in the first field.
  useEffect(() => {
    rootRef.current?.querySelector<HTMLElement>('input, textarea, [contenteditable="true"]')?.focus()
  }, [])

  useEffect(() => {
    if (!showCc || !ccRevealedByUser.current) return
    ccRevealedByUser.current = false
    ccRowRef.current?.querySelector('input')?.focus()
  }, [showCc])

  // ── submit ────────────────────────────────────────────────────────────────
  const handoffMutation = useMutation({
    mutationFn: async ({
      values,
      submittedMode,
    }: {
      values: FormValues
      submittedMode: HandoffMode
    }): Promise<{ entryId: number; url: string | null }> => {
      const to = (values.to ?? []).filter(Boolean)
      const cc = (values.cc ?? []).filter(Boolean)
      const isMailto = submittedMode === 'mailto'
      // Mailto is plain text and thread-less: the quote would only be noise.
      const html = isMailto ? stripQuote(values.body ?? '') : (values.body ?? '')
      const firstBook = references.find((r) => r.kind === 'book')
      const firstEmployee = references.find((r) => r.kind === 'employee')
      const result = await api.emailHandoff(
        {
          to,
          cc,
          subject: values.subject,
          html,
          mode: submittedMode,
          related_book_id: firstBook ? Number(firstBook.id) : null,
          related_employee_id: firstEmployee ? String(firstEmployee.id) : null,
          in_reply_to: source ? tagToMessageId(source.tags) : null,
          references: source?.email_references ?? null,
          // Mailto relies on Outlook's own signature.
          use_signature: isMailto ? false : useSignature,
        },
        isMailto ? [] : allFiles,
      )
      return {
        entryId: result.ledger_entry_id,
        url: isMailto
          ? buildMailtoUrl(to, cc, values.subject, htmlToPlainText(html))
          : null,
      }
    },
    onSuccess: ({ entryId, url }) => {
      // Release both navigation guards before launching mailto or closing.
      leaving.current = true
      const values = getValues()
      for (const addr of [...(values.to ?? []), ...(values.cc ?? [])]) pushRecentRecipient(addr)
      if (prefill?.basketKey) {
        recordRecipientsForForm(prefill.basketKey, (values.to ?? []).filter(Boolean))
        clearBasket(prefill.basketKey)
      }
      void queryClient.invalidateQueries({ queryKey: ['ledger'] })
      if (url) {
        browserNavigation.assign(url)
      } else {
        toast.success(t('ledger.outlook.handoff.draftCreated'))
      }
      onHandedOff(entryId)
    },
    onError: (err, { submittedMode }) => {
      // A proxy timeout or a lost HTTP reply doesn't prove that APPEND failed.
      const lostReply = err instanceof TypeError ||
        (err instanceof ApiError && err.status >= 500 && err.code === `HTTP_${err.status}`)
      toast.error(submittedMode === 'draft' && lostReply
        ? t('errors.emailHandoff.uncertain')
        : apiErrorMessage(err))
    },
  })

  // Leave files in the mounted form, never in history or browser storage.
  // Read the current editor value only on exit, not on every keystroke.
  const hasContent = useCallback((): boolean => {
    if (leaving.current) return false
    if (hasAttachments || references.length > 0) return true
    const v = getValues()
    if (v.subject.trim() || v.to.some(Boolean) || v.cc.some(Boolean)) return true
    const { body } = new DOMParser().parseFromString(v.body, 'text/html')
    return !!body.textContent?.trim() || !!body.querySelector('img,table')
  }, [getValues, hasAttachments, references.length])

  const blocker = useBlocker(hasContent)
  useEffect(() => {
    function warn(event: BeforeUnloadEvent): void {
      if (!hasContent()) return
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [hasContent])

  function keepEditing(): void {
    if (blocker.state === 'blocked') blocker.reset()
    setDiscardOpen(false)
  }

  const handleClose = useCallback(() => {
    if (hasContent()) {
      setDiscardOpen(true)
      return
    }
    onClose()
  }, [hasContent, onClose])

  function addFiles(list: FileList | null): void {
    if (!list) return
    const next = [...files]
    for (const f of Array.from(list)) {
      if (!next.some((x) => x.name === f.name && x.size === f.size)) next.push(f)
    }
    if (next.reduce((sum, f) => sum + f.size, 0) > MAX_ATTACHMENTS_BYTES) {
      toast.error(
        t('compose.attachmentsTooLarge', {
          max: formatBytes(MAX_ATTACHMENTS_BYTES),
          defaultValue: 'Attachments exceed the {{max}} limit',
        }),
      )
      return
    }
    setFiles(next)
  }

  const title =
    mode === 'reply'
      ? t('compose.title.reply', { defaultValue: 'Reply' })
      : mode === 'replyall'
        ? t('compose.title.replyAll', { defaultValue: 'Reply All' })
        : mode === 'forward'
          ? t('compose.title.forward', { defaultValue: 'Forward' })
          : t('compose.title.new', { defaultValue: 'New email' })

  const notice = !draftAvailable
    ? t('ledger.outlook.handoff.noAccount')
    : forcedDraftReason === 'attachments'
      ? t('ledger.outlook.handoff.forcedByAttachments')
      : forcedDraftReason === 'length'
        ? t('ledger.outlook.handoff.forcedByLength')
        : null

  const totalBytes = allFiles.reduce((sum, file) => sum + file.size, 0)
  const hasUnstoredAttachment = allFiles.some((file) => !previewKind(file.name))
  const manualIndex = previewFile ? files.indexOf(previewFile) : -1
  const referenceIndex = previewFile && manualIndex < 0 ? refPdfList.indexOf(previewFile) : -1
  const previewIndex = referenceIndex < 0 ? manualIndex : files.length + referenceIndex
  const previewFiles: PreviewFile[] | null = previewIndex < 0 ? null : [
    ...files.map((file) => ({
      id: JSON.stringify(['draft', file.name, file.size, file.lastModified]),
      name: file.name,
      size: file.size,
      load: async () => file,
    })),
    ...Array.from(refPdfFiles, ([documentId, file]) => ({
      id: `reference:${documentId}`,
      name: file.name,
      size: file.size,
      // Preview the exact PDF this draft will send. Recheck the same document
      // gate before exposing the already captured attachment for that reference.
      load: async () => file,
      checkAccess: (signal: AbortSignal) => request<void>('GET', `/documents/${documentId}`, undefined, signal),
    })),
  ]

  return (
    <section
      ref={rootRef}
      aria-labelledby="ledger-compose-title"
      className="flex h-full min-h-0 flex-1 flex-col bg-background"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented && !discardOpen && blocker.state !== 'blocked' && !refPickerOpen && !previewFiles) handleClose()
      }}
    >
      <FormProvider {...methods}>
        <form
          onSubmit={handleSubmit((values) => {
            if (!(values.to ?? []).some(Boolean)) {
              toast.error(t('compose.toRequired', { defaultValue: 'At least one recipient is required' }))
              return
            }
            if (totalBytes > MAX_ATTACHMENTS_BYTES) {
              toast.error(t('compose.attachmentsTooLarge', {
                max: formatBytes(MAX_ATTACHMENTS_BYTES),
                defaultValue: 'Attachments exceed the {{max}} limit',
              }))
              return
            }
            handoffMutation.mutate({ values, submittedMode: effectiveMode })
          })}
          className="flex min-h-0 flex-1 flex-col"
        >
          <header className="flex shrink-0 items-center gap-3 border-b border-hairline bg-surface px-4 py-3 sm:px-6">
            <button
              type="button"
              onClick={handleClose}
              className="inline-flex flex-none items-center justify-center gap-1.5 rounded-full px-3 py-1 text-sm text-muted-foreground hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
            >
              <ArrowLeft className="h-4 w-4 rtl:rotate-180" strokeWidth={1.5} />
              <span className="sr-only sm:not-sr-only">{t('ledger.outlook.back')}</span>
            </button>
            <span className="hidden text-border sm:inline" aria-hidden="true">/</span>
            <h2
              id="ledger-compose-title"
              className="min-w-0 flex-1 truncate text-lg font-semibold tracking-tight text-foreground"
              dir="auto"
            >
              {title}
              {source && ` — ${source.subject}`}
            </h2>
            <Button
              type="submit"
              className="flex-none rounded-full pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
              disabled={handoffMutation.isPending}
            >
              {handoffMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5 rtl:-scale-x-100" />
              )}
              <span className="sr-only sm:not-sr-only">{t('ledger.outlook.handoff.submit')}</span>
            </Button>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto grid w-full max-w-[1440px] grid-cols-[minmax(0,1fr)] gap-4 p-3 sm:p-6 lg:h-full lg:grid-cols-[minmax(0,1fr)_340px]">
              {/* ── The message ─────────────────────────────────────────── */}
              <div className="flex flex-col gap-2.5 rounded-2xl border border-hairline bg-surface p-3.5 sm:p-5 md:min-h-[640px] lg:min-h-0">
                {/* To row — chips + inline Cc / Lists ▾ / ＋ Ref controls */}
                <div className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-start gap-x-2 gap-y-1.5">
                    <div className="flex min-h-9 min-w-[min(100%,18rem)] flex-1 rounded-md border border-input bg-surface px-2 py-1 focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-1 focus-within:ring-offset-background">
                      <Controller
                        control={control}
                        name="to"
                        rules={{ validate: (v) => v.length > 0 }}
                        render={({ field }) => (
                          <RecipientChipsInput
                            value={field.value}
                            onChange={field.onChange}
                            contacts={contacts}
                            employeeQuery={employeeLookup}
                            onPickEmployee={handlePickEmployee}
                            label={t('compose.to', { defaultValue: 'To' })}
                            placeholder="name@example.com"
                          />
                        )}
                      />
                    </div>
                    <div className="flex flex-none items-center gap-1.5 pt-1.5">
                      {!showCc && (
                        <button
                          type="button"
                          onClick={() => {
                            ccRevealedByUser.current = true
                            setShowCc(true)
                          }}
                          className="rounded-full px-2 py-0.5 text-[11px] font-semibold text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground"
                        >
                          {t('compose.cc', { defaultValue: 'Cc' })}
                        </button>
                      )}
                      <RecipientListsMenu
                        current={{ to: watchedTo, cc: watchedCc }}
                        onApply={(next) => {
                          setValue('to', next.to, { shouldDirty: true })
                          setValue('cc', next.cc, { shouldDirty: true })
                          if (next.cc.length > 0) setShowCc(true)
                        }}
                      />
                      <button
                        ref={addRefBtnRef}
                        type="button"
                        aria-label={t('ledger.outlook.ref.add', { defaultValue: 'Add reference' })}
                        title={t('ledger.outlook.ref.add', { defaultValue: 'Add reference' })}
                        onClick={() => setRefPickerOpen((v) => !v)}
                        className="inline-flex items-center gap-1 rounded-full border border-dashed border-primary/40 px-2 py-0.5 text-[11px] font-semibold text-primary transition-colors hover:bg-primary-soft/70"
                      >
                        <Plus className="h-3 w-3" strokeWidth={2.4} aria-hidden />
                        {refLabel}
                      </button>
                    </div>
                  </div>
                  {errors.to && (
                    <span className="text-xs text-accent">
                      {t('compose.toRequired', {
                        defaultValue: 'At least one recipient is required',
                      })}
                    </span>
                  )}
                  {refPickerOpen && (
                    <ReferencePicker
                      anchorRef={addRefBtnRef}
                      onClose={() => setRefPickerOpen(false)}
                      onPick={(ref) => {
                        addReference(ref)
                        setRefPickerOpen(false)
                      }}
                    />
                  )}
                </div>

                {showCc && (
                  <div
                    ref={ccRowRef}
                    className="flex min-h-9 w-full rounded-md border border-input bg-surface px-2 py-1 focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-1 focus-within:ring-offset-background"
                  >
                    <Controller
                      control={control}
                      name="cc"
                      render={({ field }) => (
                        <RecipientChipsInput
                          value={field.value}
                          onChange={field.onChange}
                          contacts={contacts}
                          employeeQuery={employeeLookup}
                          onPickEmployee={handlePickEmployee}
                          label={t('compose.cc', { defaultValue: 'Cc' })}
                        />
                      )}
                    />
                  </div>
                )}

                <div className="flex flex-col gap-1">
                  <Input
                    type="text"
                    aria-label={t('compose.subject', { defaultValue: 'Subject' })}
                    placeholder={t('compose.subject', { defaultValue: 'Subject' })}
                    {...register('subject', { required: true })}
                    className="text-sm font-medium"
                    dir="auto"
                  />
                  {errors.subject && (
                    <span className="text-xs text-accent">
                      {t('compose.subjectRequired', { defaultValue: 'Subject is required' })}
                    </span>
                  )}
                </div>

                {references.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    {references.map((ref) => (
                      <span
                        key={`${ref.kind}-${ref.id}`}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11.5px] font-semibold',
                          ref.kind === 'employee'
                            ? 'bg-primary-soft text-primary'
                            : 'bg-accent-soft text-accent',
                        )}
                      >
                        <span aria-hidden="true">{ref.kind === 'employee' ? '👤' : '📕'}</span>
                        <span className="font-mono">{ref.token}</span>
                        <button
                          type="button"
                          aria-label={`${t('common.remove', { defaultValue: 'Remove' })} ${ref.token}`}
                          onClick={() => removeReference(ref)}
                          className="opacity-60 transition-opacity hover:opacity-100"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                    {references.some((r) => r.kind === 'book') && (
                      <RefPdfToggle
                        on={attachRefPdf}
                        onToggle={() => setAttachRefPdf((v) => !v)}
                        label={t('ledger.outlook.ref.attachPdf', {
                          defaultValue: 'Attach the reference’s PDF when available',
                        })}
                        pdfLabel={t('ledger.outlook.ref.pdf', { defaultValue: 'PDF' })}
                      />
                    )}
                  </div>
                )}

                {tableVariants && (
                  <div
                    role="group"
                    aria-labelledby="compose-table-language"
                    className="flex flex-wrap items-center gap-2 text-[11.5px]"
                  >
                    <span id="compose-table-language" className="font-semibold text-muted-foreground">
                      {t('ledger.outlook.tableLanguage')}
                    </span>
                    {(['ar', 'en'] as const).map((lang) => (
                      <button
                        key={lang}
                        type="button"
                        lang={lang}
                        aria-pressed={tableLanguage === lang}
                        onClick={() => switchTableLanguage(lang)}
                        className={cn(
                          'rounded-full px-2.5 py-0.5 font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          tableLanguage === lang
                            ? 'bg-primary text-primary-foreground hover:bg-primary-hover'
                            : 'bg-surface-tinted text-muted-foreground hover:bg-surface-tinted/70',
                        )}
                      >
                        {lang === 'ar' ? 'العربية' : 'English'}
                      </button>
                    ))}
                  </div>
                )}

                <RichEditor
                  name="body"
                  variant="full"
                  fillHeight={!isMobile}
                  height={isMobile ? 280 : undefined}
                  minHeightPx={isMobile ? 240 : 440}
                  label_en={t('compose.body', { defaultValue: 'Message' })}
                  label_ar={t('compose.body', { defaultValue: 'Message' })}
                  defaultValue={initial.body}
                />
              </div>

              {/* ── How it reaches Outlook, and what travels with it ──────── */}
              <aside className="flex flex-col gap-4 lg:min-h-0 lg:overflow-y-auto">
                {/* Mode — the one decision this surface exists to make. */}
                <fieldset className="flex flex-col gap-1.5 rounded-2xl border border-hairline bg-surface px-4 py-3.5">
                  <legend className="px-1 text-[0.72em] font-semibold uppercase tracking-[0.1em] text-muted-foreground rtl:normal-case rtl:tracking-normal">
                    {t('ledger.outlook.handoff.modeLegend')}
                  </legend>
                  <p className="mb-1 flex flex-wrap items-baseline gap-x-2 px-1.5 text-[0.8em]">
                    <span className="font-semibold text-muted-foreground">
                      {t('ledger.outlook.handoff.from')}
                    </span>
                    {effectiveMode === 'draft' && accountEmail ? (
                      <span className="min-w-0 break-all text-foreground" dir="ltr">
                        {accountEmail}
                      </span>
                    ) : (
                      <span className="min-w-0 text-foreground">
                        {t('ledger.outlook.handoff.fromOutlook')}
                      </span>
                    )}
                  </p>
                  <ModeOption
                    id="handoff-mode-draft"
                    checked={effectiveMode === 'draft'}
                    disabled={!draftAvailable}
                    label={t('ledger.outlook.handoff.modeDraft')}
                    hint={t('ledger.outlook.handoff.modeDraftHint')}
                    onSelect={() => setChosenMode('draft')}
                  />
                  <ModeOption
                    id="handoff-mode-mailto"
                    checked={effectiveMode === 'mailto'}
                    disabled={draftAvailable && forcedDraftReason !== null}
                    label={t('ledger.outlook.handoff.modeMailto')}
                    hint={t('ledger.outlook.handoff.modeMailtoHint')}
                    onSelect={() => setChosenMode('mailto')}
                  />
                  {notice && (
                    <p
                      role="status"
                      className="mt-0.5 flex items-start gap-1.5 px-1 text-[0.76em] leading-snug text-muted-foreground"
                    >
                      <span aria-hidden="true">↳</span>
                      <span dir="auto">{notice}</span>
                    </p>
                  )}
                  {effectiveMode === 'draft' && (
                    <label className="mt-1.5 flex cursor-pointer items-center gap-2 border-t border-hairline px-1.5 pt-2.5 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={useSignature}
                        onChange={(e) => setUseSignature(e.target.checked)}
                        className="h-3.5 w-3.5 accent-primary"
                      />
                      {t('compose.includeSignature')}
                    </label>
                  )}
                </fieldset>

                {/* Attachments — draft-only cargo, so hidden in mailto mode. */}
                {effectiveMode === 'draft' && (
                  <section
                    aria-labelledby="compose-attachments-title"
                    className="flex flex-col gap-2.5 rounded-2xl border border-hairline bg-surface px-4 py-3.5"
                  >
                    <h3
                      id="compose-attachments-title"
                      className="flex items-center gap-1.5 text-[0.72em] font-semibold uppercase tracking-[0.1em] text-muted-foreground rtl:normal-case rtl:tracking-normal"
                    >
                      <Paperclip className="h-3.5 w-3.5" aria-hidden />
                      {t('compose.attachments', { defaultValue: 'Attachments' })}
                      {allFiles.length > 0 && (
                        <span className="font-mono normal-case tracking-normal" dir="ltr">
                          ({allFiles.length} · {formatBytes(totalBytes)})
                        </span>
                      )}
                    </h3>
                    {hasUnstoredAttachment && (
                      <p role="status" className="rounded-md bg-warning-soft px-2.5 py-2 text-sm text-warning">
                        {t('ledger.viewer.emailNotStored')}
                      </p>
                    )}
                    {allFiles.length > 0 && (
                      <ul className="flex flex-col gap-1.5">
                        {files.map((f, i) => (
                          <AttachmentRow
                            key={`${f.name}-${f.size}-${i}`}
                            file={f}
                            onOpen={() => setPreviewFile(f)}
                            openLabel={t('compose.openAttachment', { name: f.name })}
                            removeLabel={t('compose.removeAttachment', { name: f.name })}
                            onRemove={() => setFiles(files.filter((_, x) => x !== i))}
                          />
                        ))}
                        {refPdfList.map((f) => (
                          <AttachmentRow
                            key={`refpdf-${f.name}`}
                            file={f}
                            onOpen={() => setPreviewFile(f)}
                            openLabel={t('compose.openAttachment', { name: f.name })}
                            badge={refLabel}
                          />
                        ))}
                      </ul>
                    )}
                    <div
                      onDragOver={(e) => {
                        e.preventDefault()
                        setDragOver(true)
                      }}
                      onDragLeave={() => setDragOver(false)}
                      onDrop={(e) => {
                        e.preventDefault()
                        setDragOver(false)
                        addFiles(e.dataTransfer.files)
                      }}
                      onClick={() => fileInputRef.current?.click()}
                      className={cn(
                        'flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed px-4 py-5 text-center text-sm transition-colors',
                        dragOver
                          ? 'border-primary bg-primary-soft text-primary'
                          : 'border-border bg-surface-tinted text-muted-foreground hover:border-primary/60',
                      )}
                    >
                      <Paperclip className="h-4 w-4" strokeWidth={1.5} />
                      <span>
                        {t('compose.dropFiles', {
                          defaultValue: 'Drop files here or click to browse',
                        })}
                      </span>
                      <span className="text-[0.8em]">
                        {/* FSI…PDI keeps "20.0 MB" in order inside the Arabic sentence. */}
                        {t('compose.attachmentsLimit', {
                          max: `\u2068${formatBytes(MAX_ATTACHMENTS_BYTES)}\u2069`,
                        })}
                      </span>
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        className="hidden"
                        onChange={(e) => {
                          addFiles(e.target.files)
                          e.target.value = ''
                        }}
                      />
                    </div>
                  </section>
                )}
              </aside>
            </div>
          </div>
        </form>
      </FormProvider>

      {previewFiles && effectiveMode === 'draft' && (
        <UnifiedPreview files={previewFiles} startIndex={previewIndex} onClose={() => setPreviewFile(null)} />
      )}

      <AlertDialog open={discardOpen || blocker.state === 'blocked'} onOpenChange={(open) => { if (!open) keepEditing() }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('ledger.outlook.handoff.discardTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('ledger.outlook.handoff.discardDesc')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={keepEditing}>
              {t('ledger.draftCompose.keepEditing', { defaultValue: 'Keep editing' })}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                leaving.current = true
                setDiscardOpen(false)
                onClose(blocker.state === 'blocked' ? blocker.proceed : undefined)
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive"
            >
              {t('ledger.draftCompose.discard', { defaultValue: 'Discard' })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

// ─── local presentational pieces ─────────────────────────────────────────────

/**
 * One handoff mode. A real radio (not a styled div) so the group is a single
 * arrow-key stop and screen readers announce "1 of 2"; the checkmark backs the
 * colour up so selection is never colour-only.
 *
 * The wrapping <label> would otherwise fold the consequence line into the
 * radio's accessible name ("Draft in Outlook Full formatting, your signature…").
 * An explicit `aria-label` keeps the name exactly the visible mode label and
 * `aria-describedby` hands the consequence over as a description, which is
 * where assistive tech expects it.
 */
function ModeOption({
  id,
  checked,
  disabled,
  label,
  hint,
  onSelect,
}: {
  id: string
  checked: boolean
  disabled: boolean
  label: string
  hint: string
  onSelect: () => void
}): React.JSX.Element {
  const hintId = `${id}-hint`
  return (
    <label
      className={cn(
        'flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 transition-colors',
        disabled ? 'cursor-not-allowed opacity-55' : 'hover:bg-surface-tinted',
      )}
    >
      <input
        type="radio"
        name="handoff-mode"
        checked={checked}
        disabled={disabled}
        onChange={onSelect}
        aria-label={label}
        aria-describedby={hintId}
        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-primary"
      />
      <span className="min-w-0">
        <span className="flex items-center gap-1.5 text-[0.86em] font-semibold text-foreground">
          {label}
          {checked && <Check className="h-3 w-3 text-primary" strokeWidth={2.6} aria-hidden />}
        </span>
        <span
          id={hintId}
          className="mt-px block text-[0.76em] leading-snug text-muted-foreground"
          dir="auto"
        >
          {hint}
        </span>
      </span>
    </label>
  )
}

/** One attachment: open it to check before handoff; user files can be removed,
 *  reference PDFs follow their reference chip instead and carry its badge. */
function AttachmentRow({
  file,
  onOpen,
  openLabel,
  removeLabel,
  onRemove,
  badge,
}: {
  file: File
  onOpen: () => void
  openLabel: string
  removeLabel?: string
  onRemove?: () => void
  badge?: string
}): React.JSX.Element {
  return (
    <li className="flex items-center gap-2 rounded-lg bg-surface-tinted px-2.5 py-2 text-sm">
      <button
        type="button"
        onClick={onOpen}
        aria-label={openLabel}
        title={openLabel}
        className="flex min-w-0 flex-1 items-center gap-2 rounded text-start hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
      >
        <Eye className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden />
        <span className="min-w-0 flex-1 truncate" dir="auto">
          {file.name}
        </span>
      </button>
      {badge && (
        <span className="flex-none rounded-sm bg-primary-soft px-1 py-0.5 text-[10px] font-semibold uppercase text-primary-on-soft">
          {badge}
        </span>
      )}
      <span className="flex-none font-mono text-xs text-muted-foreground" dir="ltr">
        {formatBytes(file.size)}
      </span>
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          className="flex-none rounded p-0.5 text-muted-foreground hover:text-foreground"
          aria-label={removeLabel}
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.5} />
        </button>
      )}
    </li>
  )
}

function RefPdfToggle({
  on,
  onToggle,
  label,
  pdfLabel,
}: {
  on: boolean
  onToggle: () => void
  label: string
  pdfLabel: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onToggle}
      title={label}
      aria-label={label}
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold transition-colors',
        on
          ? 'bg-primary text-primary-foreground hover:bg-primary-hover'
          : 'bg-surface-tinted text-muted-foreground hover:bg-surface-tinted/70',
      )}
    >
      <Paperclip className="h-3 w-3" strokeWidth={2} aria-hidden />
      {pdfLabel}
    </button>
  )
}
