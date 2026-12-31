import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { BookText, Check, ClipboardPlus, FilePlus2, Link2, Send, Trash2, UserRoundPlus, X } from 'lucide-react'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { useTranslation } from 'react-i18next'
import { useBlocker, useLocation, useNavigate } from 'react-router-dom'
import { serviceHref } from '@/lib/quickActions'
import { ledgerPaperServices, ledgerReturnState, type LedgerPaperService } from '../booksLedgerReturn'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { ApiError, type BookRead } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { pickEmployeeName } from '@/lib/employeeName'
import { useCapabilities } from '@/lib/useCapabilities'
import { departmentLabel, useLedgerDirectory } from '../org/directory'
import { WorkingCopies } from '../copies/WorkingCopies'
import { postApi, type PostDetail, type PostLink, type PostPermit, type PostRow, type PostWarning } from './postApi'
import { PostComposeAccessDialog, PostComposeLeaveDialog } from './PostComposeDialogs'
import {
  bookToPostLink,
  POST_BOOK_LIMIT,
  POST_BODY_LIMIT,
  POST_SUBJECT_LIMIT,
  postComposeName,
  postHasUnavailableBook,
  usePostComposeDraft,
} from './PostComposeDraft'
import { PostComposeEditor } from './PostComposeEditor'
import { PostComposeBookPicker, PostComposePeoplePicker } from './PostComposePickers'
import { PostComposeFiles } from './PostComposeFiles'
import { PostRoutePreview, type RouteDirectory } from './PostRoutePreview'
import { PostReviewActions } from './PostReviewActions'
import { PostRouteHistory } from './PostRouteHistory'
import { PostReaderPerson, PostReaderTime } from './PostReaderFields'
import { postFlowError, usePostRoute, type PostLevel, type PostPriority } from './postFlowApi'

const TITLE = { new: 'newPost', reply: 'privateReply', reply_all: 'replyAll', forward: 'forward' } as const
const AUTOSAVE_MS = 700
const LEVELS = ['general', 'personal', 'directed', 'secret'] as const

type Phase = 'checking' | 'sending' | 'leaving'

interface Props {
  draft: PostDetail | null
  source: PostDetail | null
  kind: PostRow['kind']
  book: BookRead | null
  linkMissed?: boolean
  department?: string | null
  onClose: () => void
  onSent: (sent: PostDetail) => void
  onSaved: (id: number) => void
}

type ComposeOptions = (Props & { reviewing?: false }) | (Omit<Props, 'onSent'> & { reviewing: true; onSent?: never })

interface AccessReview {
  id: number
  revision: number
  warnings: PostWarning[]
  books: PostLink[]
}

export function PostCompose(props: Props): React.JSX.Element {
  return <ComposeDirectory {...props} />
}

export function PostReviewEditor({ post, onClose, onChange }: {
  post: PostDetail
  onClose: () => void
  onChange: () => void
}): React.JSX.Element {
  return (
    <ComposeDirectory
      draft={post}
      source={null}
      kind={post.kind}
      book={null}
      reviewing
      onClose={onClose}
      onSaved={onChange}
    />
  )
}

function ComposeDirectory(props: ComposeOptions): React.JSX.Element {
  const directory = useLedgerDirectory()
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose' })
  if (directory.data) return <ComposeForm {...props} directory={directory.data} />
  return (
    <div className="flex min-w-0 flex-1 flex-col items-start gap-3 p-4 sm:p-6">
      {directory.isError ? (
        <>
          <p role="alert" className="text-sm text-destructive-text">{t('recipients.loadFailed')}</p>
          <Button type="button" variant="outline" onClick={() => { void directory.refetch() }}>{t('route.retry')}</Button>
        </>
      ) : <p role="status" className="text-sm text-muted-foreground">{t('recipients.loading')}</p>}
      <Button type="button" variant="ghost" onClick={props.onClose}>{t('cancel')}</Button>
    </div>
  )
}

function ComposeForm({
  draft, source, kind, book, linkMissed, department, onClose, onSent, onSaved, directory, reviewing = false,
}: ComposeOptions & { directory: RouteDirectory }): React.JSX.Element {
  const { user } = useAuth()
  const { has } = useCapabilities()
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.post.compose' })
  const { t: routeT } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose' })
  const form = usePostComposeDraft({
    draft, source, kind, book, me: user?.id, people: directory.people, reviewing,
    department: department && directory.mine.includes(department) ? department : (directory.mine[0] ?? null),
  }, onSaved)
  const { dirty, saving, error, fields, post, uploads, reshares, removals, files, persist, hasPendingWork } = form
  const titleId = useId()
  const subjectId = useId()
  const messageId = useId()
  const departmentId = useId()
  const levelId = useId()
  const priorityId = useId()
  const departmentPicker = useRef<HTMLSelectElement>(null)
  const levelPicker = useRef<HTMLSelectElement>(null)
  const peopleButton = useRef<HTMLButtonElement>(null)
  const booksButton = useRef<HTMLButtonElement>(null)
  const sendButton = useRef<HTMLButtonElement>(null)
  const subjectInput = useRef<HTMLInputElement>(null)
  const editor = useRef<HTMLDivElement>(null)
  const [picker, setPicker] = useState<'people' | 'books' | null>(null)
  const [review, setReview] = useState<AccessReview | null>(null)
  const [attempted, setAttempted] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [closeRequested, setCloseRequested] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [phase, setPhase] = useState<Phase | null>(null)
  const phaseRef = useRef<Phase | null>(null)
  const leaving = useRef(false)
  const locked = phase !== null
  const reply = form.kind === 'reply' || form.kind === 'reply_all'
  const previousReply = !reviewing && reply && (source?.previous === true || draft?.previous === true)
  const restrictedAudience = reply && source ? source.reply : undefined
  const directedForward = !reviewing && form.kind === 'forward' && source?.level === 'directed'
  const sourceRef = source?.ref ?? draft?.parent_ref
  const language = i18n.language
  const returned = !reviewing && draft?.state === 'returned'
  const returnEvent = returned ? draft.routing?.events.findLast((event) => event.action === 'return') : undefined
  const hasContent = !!fields.bodyHtml || files.length > removals.length || uploads.length > 0 || reshares.length > 0 || fields.books.length > 0
  const hasAudience = fields.recipients.length > 0 || fields.departments.length > 0
  const invalidOrigin = !reviewing && (fields.department === null || !directory.mine.includes(fields.department))
  const invalidDepartments = fields.level !== 'general' && fields.departments.length > 0
  const subjectError = attempted && !fields.subject.trim()
  const recipientsError = attempted && !hasAudience
  const messageError = attempted && !hasContent
  const unavailableBook = !reviewing && !returned && postHasUnavailableBook(fields.books)
  const draftError = error && t(error.key, { detail: error.detail, name: error.name, max: POST_BODY_LIMIT })
  const routeEnabled = hasAudience && !invalidOrigin && !invalidDepartments
  const route = usePostRoute(user?.id, {
    department: fields.department,
    departments: fields.departments,
    recipient_ids: fields.recipients.map(({ id }) => id),
    level: fields.level,
    parent_id: form.parentId,
    kind: form.kind,
    ...(reviewing && post ? { post_id: post.id } : {}),
  }, routeEnabled)

  const shouldBlock = useCallback(
    () => !leaving.current && (hasPendingWork() || phaseRef.current !== null),
    [hasPendingWork],
  )
  const blocker = useBlocker(shouldBlock)
  const askToLeave = closeRequested || blocker.state === 'blocked'
  const navigate = useNavigate()
  const location = useLocation()
  const [missed, setMissed] = useState(linkMissed)
  // Once the draft is durable, remove the one-use return marker. Reloading
  // after an intentional unlink must not add it back or report a failed link.
  useEffect(() => {
    if (!draft || reviewing || dirty || saving || locked || askToLeave || !location.state?.createdRecord) return
    navigate({ search: location.search }, { replace: true, state: null })
  }, [draft, reviewing, dirty, saving, locked, askToLeave, location, navigate])

  useEffect(() => {
    if (reviewing || invalidOrigin || invalidDepartments || !dirty || saving || error || locked || review || discard || askToLeave) return
    const timer = window.setTimeout(() => {
      void persist()
    }, AUTOSAVE_MS)
    return () => window.clearTimeout(timer)
  }, [askToLeave, dirty, discard, error, fields, invalidDepartments, invalidOrigin, locked, persist, removals, reshares, review, reviewing, saving, uploads])

  useEffect(() => {
    if (!dirty && !saving && !locked) return
    function preventUnload(event: BeforeUnloadEvent): void {
      if (shouldBlock()) {
        event.preventDefault()
        event.returnValue = true
      }
    }
    window.addEventListener('beforeunload', preventUnload)
    return () => window.removeEventListener('beforeunload', preventUnload)
  }, [dirty, locked, saving, shouldBlock])

  function setAction(next: Phase | null): void {
    phaseRef.current = next
    setPhase(next)
  }

  function close(): void {
    if (shouldBlock()) setCloseRequested(true)
    else onClose()
  }

  async function discardDraft(): Promise<void> {
    if (phaseRef.current || !post || saving) return
    setAction('leaving')
    try {
      await postApi.discard(post.id, post.revision)
      leave()
    } catch (cause) {
      setSendError(t('discardFailed', { detail: postFlowError(cause) }))
      setAction(null)
    }
  }

  function keepEditing(): void {
    setCloseRequested(false)
    if (blocker.state === 'blocked') blocker.reset()
  }

  function leave(): void {
    leaving.current = true
    if (blocker.state === 'blocked') blocker.proceed()
    else onClose()
  }

  async function createRecord(service: LedgerPaperService): Promise<void> {
    if (phaseRef.current || !user) return
    setAction('leaving')
    try {
      // Join any autosave and finish pending file operations before leaving.
      if (!await form.flush(true)) return
      const saved = form.latest.current.post
      if (!saved || hasPendingWork()) return
      leaving.current = true
      navigate(serviceHref(service), {
        replace: true,
        state: ledgerReturnState({ accountId: user.id, draftId: saved.id, revision: saved.revision }),
      })
    } finally {
      setAction(null)
    }
  }

  async function saveAndLeave(): Promise<void> {
    if (phaseRef.current !== null) return
    setAction('leaving')
    try {
      if (await form.flush()) leave()
    } finally {
      setAction(null)
    }
  }

  async function send(id: number, revision: number, permits: PostPermit[]): Promise<void> {
    setAction('sending')
    let sent: PostDetail
    try {
      sent = await postApi.send(id, revision, permits)
    } catch (cause) {
      setReview(null)
      const uncertain = cause instanceof TypeError || (cause instanceof ApiError && cause.status >= 500)
      setSendError(uncertain ? t('sendUncertain') : t('sendFailed', { detail: postFlowError(cause) }))
      return
    }
    leaving.current = true
    onSent?.(sent)
  }

  async function prepareToSend(): Promise<void> {
    if (phaseRef.current !== null || review || (routeEnabled && (!route.data || route.isError))) return
    setAttempted(true)
    if (invalidOrigin) {
      departmentPicker.current?.focus()
      return
    }
    if (invalidDepartments) {
      levelPicker.current?.focus()
      return
    }
    if (!hasAudience) {
      const focusTarget = peopleButton.current ?? subjectInput.current
      focusTarget?.focus()
      return
    }
    if (!fields.subject.trim()) {
      subjectInput.current?.focus()
      return
    }
    if (!hasContent) {
      editor.current?.focus()
      return
    }
    if (unavailableBook) {
      booksButton.current?.focus()
      return
    }
    setSendError(null)
    setAction(reviewing ? 'leaving' : 'checking')
    try {
      if (!(await form.flush(!reviewing))) return
      if (reviewing) {
        leave()
        return
      }
      const saved = form.latest.current.post
      if (!saved) return
      const warnings = await postApi.check(saved.id)
      if (warnings.length > 0) {
        const sourceLinks = source ? [...source.history.flatMap((message) => message.links), ...source.links] : []
        const draftLinks = draft?.history.flatMap((message) => message.links) ?? []
        setReview({
          id: saved.id,
          revision: saved.revision,
          warnings,
          books: [...draftLinks, ...sourceLinks, ...saved.links],
        })
      } else {
        await send(saved.id, saved.revision, [])
      }
    } catch (cause) {
      setSendError(t('accessFailed', { detail: postFlowError(cause) }))
    } finally {
      setAction(null)
    }
  }

  async function sendReviewed(permits: PostPermit[]): Promise<void> {
    if (!review || phaseRef.current !== null) return
    try {
      await send(review.id, review.revision, permits)
    } finally {
      setAction(null)
    }
  }

  function toggleBook(value: BookRead): void {
    setMissed(false)
    const linked = fields.books.find((item) => item.book_id === value.id)
    if (linked) form.edit({ books: fields.books.filter((item) => item !== linked) })
    else if (fields.books.length < POST_BOOK_LIMIT) form.edit({ books: [...fields.books, bookToPostLink(value)] })
  }

  const status =
    phase === 'checking'
      ? t('checkingAccess')
      : phase === 'sending'
        ? t('sending')
        : saving
          ? t('saving')
          : error
            ? t('notSaved')
            : dirty
              ? reviewing ? routeT('review.unsaved') : t('waitingToSave')
              : post
                ? t('saved')
                : null
  const author = reviewing ? draft?.sender : directory.people.find(({ id }) => id === user?.id)
  const from = author ? postComposeName(author, language) : user && pickEmployeeName({
    name_en: user.name_en || user.name_ar || user.email,
    name_ar: user.name_ar,
  }, language)
  const designation = author && pickEmployeeName({
    name_en: author.position ?? '',
    name_ar: author.position_ar ?? null,
  }, language)
  const origin = fields.department ? departmentLabel(directory, fields.department, language) : null
  const pinnedLevel = !!source && source.level !== 'general'
  const canLower = reviewing ? draft?.permissions.lower_level === true : (!returned || has('books.routing_admin'))
  const levels = LEVELS.filter((level, index) => (
    level === fields.level || (
      !pinnedLevel &&
      (level !== 'secret' || has('books.secret')) &&
      (canLower || index >= LEVELS.indexOf(draft?.level ?? 'general'))
    )
  ))
  const sendLabel = route.data?.steps.length ? routeT('submitForReview') : t('send')

  return (
    <form
      className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-surface"
      aria-labelledby={titleId}
      aria-busy={locked || saving}
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        void prepareToSend()
      }}
    >
      <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border bg-surface-raised px-4 py-3 sm:px-6">
        <div className="min-w-0">
          <h2 id={titleId} className="text-lg leading-snug font-semibold">
            {reviewing ? routeT('review.edit') : returned ? routeT('review.correct') : t(TITLE[form.kind])}
          </h2>
          {from && (
            <p className="mt-0.5 text-sm text-muted-foreground wrap-anywhere">
              {t('from')} {origin && <><bdi>{origin}</bdi> · </>}<bdi>{from}</bdi>
              {designation && <> · <bdi>{designation}</bdi></>}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1">
          {returned && post && (
            <PostReviewActions
              post={{ ...draft, revision: post.revision }}
              busy={dirty || saving || locked}
              onChange={() => {
                onSaved(draft.id)
                leave()
              }}
            />
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11 shrink-0"
            aria-label={t('close')}
            title={t('close')}
            disabled={locked}
            onClick={close}
          >
            <X className="size-5" aria-hidden />
          </Button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6">
        <div className="mx-auto max-w-4xl space-y-4">
          {returnEvent && (
            <section className="space-y-1 rounded-md border border-border bg-surface-raised p-3">
              <h3 className="text-sm font-semibold">{routeT('review.returnedReason')}</h3>
              <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                {draft?.ref && <bdi dir="ltr" className="font-mono tabular-nums">{draft.ref}</bdi>}
                {returnEvent.actor && <PostReaderPerson person={returnEvent.actor} language={language} />}
                <PostReaderTime at={returnEvent.at} />
              </p>
              {returnEvent.reason && <p dir="auto" className="text-sm whitespace-pre-wrap wrap-anywhere">{returnEvent.reason}</p>}
            </section>
          )}
          <div className="grid gap-3 @lg:grid-cols-3">
            {!reviewing && directory.mine.length > 1 && (
              <div className="min-w-0">
                <label htmlFor={departmentId} className="mb-1.5 block text-sm font-medium">{routeT('origin')}</label>
                <select
                  ref={departmentPicker}
                  id={departmentId}
                  className={`${NATIVE_SELECT} min-h-11 w-full`}
                  value={fields.department ?? ''}
                  disabled={locked}
                  aria-invalid={invalidOrigin || undefined}
                  onChange={(event) => form.edit({ department: event.currentTarget.value })}
                >
                  {invalidOrigin && <option value={fields.department ?? ''} disabled>{routeT('selectOrigin')}</option>}
                  {directory.mine.map((key) => <option key={key} value={key}>{departmentLabel(directory, key, language)}</option>)}
                </select>
              </div>
            )}
            <div className="min-w-0">
              {levels.length > 1 ? (
                <>
                  <label htmlFor={levelId} className="mb-1.5 block text-sm font-medium">{routeT('confidentiality')}</label>
                  <select
                    ref={levelPicker}
                    id={levelId}
                    aria-invalid={invalidDepartments || undefined}
                    value={fields.level}
                    className={`${NATIVE_SELECT} min-h-11 w-full`}
                    disabled={locked}
                    onChange={(event) => form.edit({ level: event.currentTarget.value as PostLevel })}
                  >
                    {levels.map((level) => <option key={level} value={level}>{routeT(`level.${level}`)}</option>)}
                  </select>
                </>
              ) : (
                <dl className="text-sm">
                  <dt className="text-muted-foreground">{routeT('confidentiality')}</dt>
                  <dd className="font-medium">{routeT(`level.${fields.level}`)}</dd>
                </dl>
              )}
            </div>
            <div className="min-w-0">
              <label htmlFor={priorityId} className="mb-1.5 block text-sm font-medium">{routeT('priority.label')}</label>
              <select
                id={priorityId}
                value={fields.priority}
                className={`${NATIVE_SELECT} min-h-11 w-full`}
                disabled={locked}
                onChange={(event) => form.edit({ priority: event.currentTarget.value as PostPriority })}
              >
                <option value="normal">{routeT('priority.normal')}</option>
                <option value="high">{routeT('priority.high')}</option>
              </select>
            </div>
          </div>
          {invalidOrigin && (
            <p role="alert" className="text-sm text-destructive-text">
              {routeT(directory.mine.length ? 'unavailableOrigin' : 'noDepartment')}
              {directory.mine.length === 1 && (
                <Button type="button" variant="ghost" className="ms-1 min-h-11" onClick={() => form.edit({ department: directory.mine[0] })}>
                  <bdi>{departmentLabel(directory, directory.mine[0], language)}</bdi>
                </Button>
              )}
            </p>
          )}

          <section aria-label={t('to')} className="border-b border-border pb-3">
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <h3 className="text-sm font-medium">{t('to')}</h3>
              {!previousReply && (
                <Button
                  ref={peopleButton}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11"
                  disabled={locked}
                  aria-invalid={recipientsError || undefined}
                  onClick={() => setPicker('people')}
                >
                  <UserRoundPlus className="size-4" aria-hidden />
                  {routeT('recipients.title')}
                </Button>
              )}
            </div>
            {hasAudience ? (
              <ul className="mt-1 flex flex-wrap gap-2">
                {fields.departments.map((key) => {
                  const name = departmentLabel(directory, key, language)
                  return (
                    <RecipientChip
                      key={key}
                      name={name}
                      disabled={locked}
                      removeLabel={routeT('recipients.removeDepartment', { name })}
                      onRemove={previousReply ? undefined : () => form.edit({ departments: fields.departments.filter((item) => item !== key) })}
                    />
                  )
                })}
                {fields.recipients.map((person) => {
                  const name = postComposeName(person, language)
                  return (
                    <RecipientChip
                      key={person.id}
                      name={name}
                      disabled={locked}
                      removeLabel={t('removePerson', { name })}
                      onRemove={previousReply ? undefined : () => form.edit({ recipients: fields.recipients.filter(({ id }) => id !== person.id) })}
                    />
                  )
                })}
              </ul>
            ) : (
              <p
                className={recipientsError ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}
                role={recipientsError ? 'alert' : undefined}
              >
                {t(previousReply ? 'replyUnavailable' : 'recipientRequired')}
              </p>
            )}
            {invalidDepartments && (
              <p role="alert" className="mt-2 text-sm text-destructive-text">{routeT('recipients.removeDepartments')}</p>
            )}
            {previousReply && <p className="mt-2 text-xs text-muted-foreground">{routeT('recipients.previous')}</p>}
          </section>
          <PostRoutePreview
            route={route}
            enabled={routeEnabled}
            sender={<bdi>{from}</bdi>}
            people={fields.recipients}
            departments={fields.departments}
            directory={directory}
          />

          <div>
            <label htmlFor={subjectId} className="mb-2 block text-sm font-medium">
              {t('subject')}
            </label>
            <Input
              ref={subjectInput}
              id={subjectId}
              dir="auto"
              required
              maxLength={POST_SUBJECT_LIMIT}
              value={fields.subject}
              disabled={locked}
              aria-invalid={subjectError}
              aria-describedby={subjectError ? `${subjectId}-error` : undefined}
              className="min-h-11 text-base"
              onChange={(event) => form.edit({ subject: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  editor.current?.focus()
                }
              }}
            />
            {subjectError && (
              <p id={`${subjectId}-error`} role="alert" className="mt-1 text-sm text-destructive">
                {t('subjectRequired')}
              </p>
            )}
          </div>

          {!reviewing && form.parentId !== null && (
            <blockquote className="rounded-md border border-border bg-surface-raised px-3 py-2.5 text-sm wrap-anywhere">
              <p className="flex flex-wrap items-baseline gap-x-2 font-medium">
                {t('source')}
                {sourceRef && (
                  <bdi dir="ltr" className="font-mono text-xs tabular-nums">
                    {sourceRef}
                  </bdi>
                )}
                {source?.subject && <bdi>{source.subject}</bdi>}
              </p>
              <p className="mt-1 text-muted-foreground">
                {routeT(form.kind === 'forward' ? 'forwardOnlyNew' : 'replyOnlyAuthorized')}
              </p>
            </blockquote>
          )}

          <PostComposeEditor
            id={messageId}
            editorRef={editor}
            initialHtml={fields.bodyHtml}
            disabled={locked}
            errorId={messageError ? `${messageId}-error` : undefined}
            onChange={(bodyHtml) => {
              if (form.latest.current.fields.bodyHtml !== bodyHtml) form.edit({ bodyHtml })
            }}
          />
          {messageError && (
            <p id={`${messageId}-error`} role="alert" className="text-sm text-destructive">
              {t('contentRequired')}
            </p>
          )}

          <div className="grid gap-4 border-t border-border pt-3 @lg:grid-cols-2">
            <PostComposeFiles
              files={files}
              uploads={uploads}
              reshares={reshares}
              removals={removals}
              postId={post?.id}
              source={source}
              busy={locked}
              saving={saving}
              onAdd={form.addFiles}
              onRemove={form.removeFile}
              onKeep={form.undoRemoveFile}
              onRemoveUpload={form.removeUpload}
              onReshare={form.addReshare}
              onRemoveReshare={form.removeReshare}
            />

            <section className="min-w-0" aria-label={t('linkedBooks')}>
              <div className="flex flex-wrap items-center gap-x-2">
                <h3 className="me-auto text-sm font-medium">{t('linkedBooks')}</h3>
                {!reviewing && !returned && form.kind === 'new' && ledgerPaperServices(has, user).map((service) => {
                  const Icon = service === 'Report' ? ClipboardPlus : FilePlus2
                  return (
                    <Button key={service} type="button" variant="ghost" size="sm" className="min-h-11"
                      disabled={locked || invalidOrigin || invalidDepartments || fields.books.length >= POST_BOOK_LIMIT}
                      onClick={() => void createRecord(service)}>
                      <Icon className="size-4" aria-hidden />{t(service === 'Report' ? 'createReport' : 'createBook')}
                    </Button>
                  )
                })}
                <Button
                  ref={booksButton}
                  className="min-h-11"
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  onClick={() => setPicker('books')}
                >
                  <Link2 className="size-4" aria-hidden />
                  {t('linkExisting')}
                </Button>
              </div>
              {missed && <p role="alert" className="mb-2 text-sm text-destructive">{t('linkMissed')}</p>}
              {unavailableBook && (
                <p role="alert" className="mb-2 text-sm text-destructive">
                  {t('removeUnavailable')}
                </p>
              )}
              {fields.books.length > 0 && (
                <ul className="divide-y divide-border">
                  {fields.books.map((link, index) => (
                    <li
                      key={link.book_id ?? `restricted:${index}`}
                      className="flex min-h-11 items-center justify-between gap-2 text-sm"
                    >
                      <BookText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1 wrap-anywhere">
                        {link.ref && (
                          <bdi dir="ltr" className="block font-mono text-xs tabular-nums text-muted-foreground">
                            {link.ref}
                          </bdi>
                        )}
                        <bdi>{link.subject ?? t(link.access === 'full' ? 'linkedBook' : 'unavailableBook')}</bdi>
                      </span>
                      {(!(reviewing || returned) || link.book_id !== null) && (
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          className="size-11 shrink-0"
                          disabled={locked}
                          aria-label={t('removeBook', { name: link.ref ?? link.subject ?? t('linkedBook') })}
                          onClick={() => form.edit({ books: fields.books.filter((item) => item !== link) })}
                        >
                          <X className="size-3.5" aria-hidden />
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
          {returned && post && (
            <>
              <WorkingCopies
                postId={post.id}
                revision={post.revision}
                busy={dirty || locked || saving}
                onChange={(revision) => {
                  form.adoptRevision(post.revision, revision)
                  onSaved(post.id)
                }}
              />
              <PostRouteHistory post={draft} directory={directory} />
            </>
          )}
        </div>
      </div>

      <footer className="shrink-0 border-t border-border bg-surface-raised px-4 py-2.5 sm:px-6">
        {(draftError || sendError) && (
          <p role="alert" className="mb-2 text-sm text-destructive wrap-anywhere">
            {draftError ?? sendError}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="me-auto flex items-center gap-1.5 text-sm text-muted-foreground">
            {!dirty && !locked && !saving && post && <Check className="size-4 shrink-0" aria-hidden />}
            {status}
          </p>
          {!reviewing && (
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              disabled={locked || saving || invalidOrigin || invalidDepartments || (!dirty && (post !== null || (!hasContent && !fields.subject.trim() && !hasAudience)))}
              onClick={() => { void persist(true) }}
            >
              {t('saveDraft')}
            </Button>
          )}
          {post && !returned && !reviewing && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label={t('discard')}
              title={t('discard')}
              disabled={locked || saving}
              onClick={() => setDiscard(true)}
            >
              <Trash2 className="size-4" aria-hidden />
            </Button>
          )}
          <ConfirmDialog
            open={discard}
            onOpenChange={setDiscard}
            destructive
            title={t('discardTitle')}
            description={t('discardDescription')}
            confirmLabel={t('discard')}
            onConfirm={() => {
              void discardDraft()
            }}
          />
          <Button
            ref={sendButton}
            type="submit"
            className="min-h-11 whitespace-normal"
            disabled={locked || invalidOrigin || (routeEnabled && (!route.data || route.isError)) || (reviewing && !dirty)}
          >
            {reviewing ? <Check className="size-4 shrink-0" aria-hidden /> : <Send className="size-4 shrink-0 rtl:-scale-x-100" aria-hidden />}
            {reviewing ? routeT('review.saveEdits') : phase === 'sending' ? t('sending') : returned ? routeT('review.resubmit') : sendLabel}
          </Button>
        </div>
      </footer>

      {picker === 'people' && (
        <PostComposePeoplePicker
          excludedId={reviewing ? draft?.sender.id : user?.id}
          directory={directory}
          returnFocusRef={peopleButton}
          recipients={fields.recipients}
          departments={fields.departments}
          allowedIds={restrictedAudience ? new Set(restrictedAudience.recipient_ids) : directedForward ? new Set([source.sender.id, ...source.recipients.map(({ id }) => id)]) : undefined}
          allowedDepartments={fields.level === 'general' ? (restrictedAudience?.departments ?? directory.departments) : []}
          onClose={() => setPicker(null)}
          onPeople={(recipients) => form.edit({ recipients })}
          onDepartment={(key) => form.edit({
            departments: fields.departments.includes(key) ? fields.departments.filter((item) => item !== key) : [...fields.departments, key],
          })}
        />
      )}
      {picker === 'books' && (
        <PostComposeBookPicker
          me={user?.id}
          returnFocusRef={booksButton}
          links={fields.books}
          onClose={() => setPicker(null)}
          onToggle={toggleBook}
        />
      )}
      {review && (
        <PostComposeAccessDialog
          warnings={review.warnings}
          books={review.books}
          recipients={directory.people}
          busy={locked}
          submitLabel={returned ? routeT('review.resubmit') : sendLabel}
          returnFocusRef={sendButton}
          onCancel={() => setReview(null)}
          onSend={(permits) => {
            void sendReviewed(permits)
          }}
        />
      )}
      <PostComposeLeaveDialog
        open={askToLeave}
        saving={saving || phase === 'leaving'}
        locked={locked}
        error={draftError}
        onCancel={keepEditing}
        onLeave={leave}
        saveLabel={reviewing ? routeT('review.saveAndLeave') : undefined}
        onSave={invalidOrigin || invalidDepartments ? undefined : () => { void saveAndLeave() }}
      />
    </form>
  )
}

function RecipientChip({ name, disabled, removeLabel, onRemove }: {
  name: string
  disabled: boolean
  removeLabel: string
  onRemove?: () => void
}): React.JSX.Element {
  return (
    <li className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md bg-surface-tinted ps-2 text-sm wrap-anywhere">
      <bdi className={onRemove ? 'py-1.5' : 'py-1.5 pe-2'}>{name}</bdi>
      {onRemove && (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-11 shrink-0"
          disabled={disabled}
          aria-label={removeLabel}
          onClick={onRemove}
        >
          <X className="size-3.5" aria-hidden />
        </Button>
      )}
    </li>
  )
}
