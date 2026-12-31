/**
 * Renewals board — Emirates ID and passport only. Stages are derived from the
 * follow-up rows; Needs action means no row and Renewed is a changed expiry
 * within the last 30 days. Stage moves and messages are server-confirmed.
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { skipToken, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { ArrowRightLeft, Clock, MessageSquare } from 'lucide-react'

import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { api, ApiError, apiErrorMessage, type ExpiryActiveStage, type ExpiryBoardCard, type ExpiryBoardOut } from '@/lib/api'
import { bidi } from '@/lib/bidi'
import { pickEmployeeName } from '@/lib/employeeName'
import { draftSession } from '@/lib/formDrafts'
import { hasResult, isRefusal } from '@/lib/queryFailure'
import { OUTCOME_UNKNOWN } from '@/lib/smsDelivery'
import { toast } from '@/lib/toast'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { BulkRenewal } from './BulkRenewal'
import { matchesPerson } from './personSearch'

// Not under ['expiry']: the device cache persists that entire namespace.
const ACCEPTED = ['accepted-renewal-messages'] as const
const SEND = ['expiry', 'send'] as const
interface Accepted {
  access: number
  toldSince: ReadonlyMap<string, string | null>
}

const STAGES: readonly ExpiryBoardCard['stage'][] = [
  'needs_action',
  'told',
  'with_authority',
  'renewed',
]
const ACTIVE_STAGES: readonly ExpiryActiveStage[] = ['needs_action', 'told', 'with_authority']

interface StageMoveInput {
  card: ExpiryBoardCard
  expiryDate: string
  seenStage: ExpiryActiveStage
  stage: ExpiryActiveStage
  undoable: boolean
  silent?: boolean
}

function renewalKey(card: Pick<ExpiryBoardCard, 'employee_id' | 'doc_type' | 'expiry_date'>): string {
  return `${card.employee_id}:${card.doc_type}:${card.expiry_date}`
}

function samePreview(card: ExpiryBoardCard, preview: ExpiryBoardCard): boolean {
  return renewalKey(card) === renewalKey(preview) && card.has_usable_phone &&
    card.stage === preview.stage && card.stage_since === preview.stage_since &&
    card.message_text === preview.message_text
}

export function ExpiryBoard({
  within,
  expiredOnly,
  search,
}: {
  within: number
  expiredOnly: boolean
  search: string
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const queryClient = useQueryClient()
  const canMoveStages = has('expiry.view') && has('employees.edit')
  const canBroadcast = has('messages.broadcast')
  const canOpenEmployee = has('employees.view')
  const canScanRenewal =
    has('expiry.view') &&
    has('employees.edit') &&
    has('employees.vault.manage') &&
    has('documents.scan')
  const [preview, setPreview] = useState<ExpiryBoardCard | null>(null)
  const [messageClosed, setMessageClosed] = useState(false)
  // List and employee editing unmount the board. Keep accepted sends in the account
  // cache until the stage is saved. Sign-out removes the cache, including this entry.
  const { data: accepted } = useQuery<Accepted>({
    queryKey: ACCEPTED,
    queryFn: skipToken,
    initialData: () => ({ access: 0, toldSince: new Map() }),
    gcTime: Infinity,
  })
  const sending = useIsMutating({ mutationKey: SEND }) > 0
  const session = draftSession()
  const owner = queryClient.getQueryCache().find({ queryKey: ACCEPTED })
  const stillOwner = () => session === draftSession() &&
    owner === queryClient.getQueryCache().find({ queryKey: ACCEPTED })
  const [updateOpen, setUpdateOpen] = useState(false)
  const [dragOver, setDragOver] = useState<ExpiryBoardCard['stage'] | null>(null)

  const query = useQuery({
    queryKey: ['expiry', 'board', within],
    queryFn: () => api.getExpiryBoard(within),
    // Refetch even on a switch back to a recently visited date window.
    staleTime: 0,
  })

  const refused = isRefusal(query.error)
  useLayoutEffect(() => {
    // Invalidate old actions, not proof of a send. The receipt has no message
    // text and cannot be used until a permitted read returns the same card.
    if (refused || !canMoveStages) {
      queryClient.setQueriesData<Accepted>({ queryKey: ACCEPTED }, (now) =>
        now && { ...now, access: now.access + 1 },
      )
    }
  }, [queryClient, refused, canMoveStages])
  const canWrite = () => stillOwner() && !refused && canMoveStages &&
    queryClient.getQueryData<Accepted>(ACCEPTED)?.access === accepted?.access

  const cards = useMemo(() => {
    let items = query.data?.items ?? []
    if (expiredOnly) items = items.filter((item) => item.days_remaining < 0)
    return items.filter((item) => matchesPerson(item, search))
  }, [query.data, expiredOnly, search])
  const byKey = useMemo(
    () => new Map(cards.map((card) => [renewalKey(card), card] as const)),
    [cards],
  )

  // A reminder can change only stage_since. Never silently switch an open preview
  // to the newer revision, even if the employee and message text are unchanged.
  const messageCard = preview && canMoveStages && canBroadcast &&
    query.data?.items.some((card) => samePreview(card, preview)) ? preview : null
  // Only the still-authorized preview that started the read may dispatch.
  // Its async continuation otherwise keeps permissions from the old render.
  const livePreview = useRef<ExpiryBoardCard | null>(null)
  useLayoutEffect(() => {
    livePreview.current = messageCard
    return () => { livePreview.current = null }
  }, [messageCard])

  const stageMutation = useMutation({
    mutationFn: async (input: StageMoveInput) => {
      if (!canWrite()) return null
      return api.setExpiryStage({
        employee_id: input.card.employee_id,
        doc_type: input.card.doc_type,
        expiry_date: input.expiryDate,
        seen_stage: input.seenStage,
        stage: input.stage,
      })
    },
    onSuccess: (saved, input) => {
      if (!saved || !canWrite()) return
      // A confirmed write must survive a failed refresh, in every cached window.
      const key = renewalKey(saved)
      queryClient.setQueriesData<ExpiryBoardOut>({ queryKey: ['expiry', 'board'] }, (board) => {
        if (!board) return
        const index = board.items.findIndex((card) => renewalKey(card) === key)
        const card = board.items[index]
        if (!card || card.stage === 'renewed') return
        if (card.stage_since && saved.stage_since && card.stage_since > saved.stage_since) return
        const needsAction = saved.stage === 'needs_action'
        const items = board.items.slice()
        items[index] = {
          ...card,
          stage: saved.stage,
          stage_since: needsAction ? null : saved.stage_since,
          no_news_days: needsAction ? null : 0,
        }
        return { ...board, items }
      })
      queryClient.setQueriesData<Accepted>({ queryKey: ACCEPTED }, (now) => {
        if (!now?.toldSince.has(key)) return now
        const toldSince = new Map(now.toldSince)
        toldSince.delete(key)
        return { ...now, toldSince }
      })
      void queryClient.invalidateQueries({ queryKey: ['expiry', 'board'] })
      if (input.silent) return
      toast.success(
        t('expiry.board.moved', { stage: t(`expiry.board.stages.${input.stage}`) }),
        input.undoable && input.seenStage !== input.stage
          ? {
              action: {
                label: t('common.undo'),
                onClick: () => {
                  if (!canWrite()) return
                  stageMutation.mutate({
                    card: input.card,
                    expiryDate: input.expiryDate,
                    seenStage: input.stage,
                    stage: input.seenStage,
                    undoable: false,
                  })
                },
              },
            }
          : undefined,
      )
    },
    onError: (error) => {
      if (!stillOwner()) return
      void queryClient.invalidateQueries({ queryKey: ['expiry', 'board'] })
      if (error instanceof ApiError && error.status === 409) {
        toast.warning(t('expiry.board.changed'))
      } else {
        toast.error(apiErrorMessage(error))
      }
    },
  })

  function moveCard(card: ExpiryBoardCard, target: ExpiryActiveStage, silent = false): void {
    // A reminder keeps the stage but restarts its "no news" count.
    if (card.stage === 'renewed' || (card.stage === target && !silent)) return
    stageMutation.mutate({
      card,
      expiryDate: card.expiry_date,
      seenStage: card.stage,
      stage: target,
      undoable: true,
      silent,
    })
  }

  const sendMutation = useMutation({
    mutationKey: SEND,
    onMutate: () => ({ stillOwner, canWrite }),
    mutationFn: async (card: ExpiryBoardCard): Promise<{ accepted: boolean; error: string | null }> => {
      // Someone may have recorded the renewal while this message was open: ask before sending.
      let latest: ExpiryBoardCard | undefined
      try {
        const fresh = await queryClient.fetchQuery({
          queryKey: ['expiry', 'board', within],
          queryFn: () => api.getExpiryBoard(within),
          staleTime: 0,
        })
        latest = fresh.items.find((item) => samePreview(item, card))
      } catch {
        return { accepted: false, error: null }
      }
      if (!latest || livePreview.current !== card || !canWrite()) {
        return { accepted: false, error: t('expiry.board.messageClosed') }
      }
      const form = new FormData()
      form.append('employee_ids', card.employee_id)
      form.append('text', card.message_text)
      try {
        const response = await api.sendAnnouncement(form)
        const outcome = response.direct_results?.find((row) => row.employee_id === card.employee_id)
        if (outcome?.ok !== true && outcome?.error === OUTCOME_UNKNOWN) {
          return { accepted: false, error: t('expiry.board.sendUnknown') }
        }
        // The server's own text is English and technical.
        return { accepted: outcome?.ok === true, error: null }
      } catch (error) {
        // No reply is not a refusal: the message may have gone out.
        const refused = error instanceof ApiError && error.status > 0 && error.status < 500
        return { accepted: false, error: refused ? apiErrorMessage(error) : t('expiry.board.sendUnknown') }
      }
    },
    onSuccess: (result, card, attempt) => {
      if (!attempt.stillOwner()) return
      setPreview(null)
      if (!result.accepted) {
        toast.error(result.error || t('expiry.board.sendFailed'))
        return
      }
      toast.success(t('expiry.board.sent'))
      if (card.stage === 'needs_action' || card.stage === 'told') {
        queryClient.setQueriesData<Accepted>({ queryKey: ACCEPTED }, (now) =>
          now && { ...now, toldSince: new Map(now.toldSince).set(renewalKey(card), card.stage_since ?? null) },
        )
        if (attempt.canWrite()) moveCard(card, 'told', true)
      }
    },
  })

  // A message already on its way reports its own result.
  if (preview !== null && (!canMoveStages || !canBroadcast || refused ||
    (!sendMutation.isPending && !messageCard && query.data !== undefined))) {
    setPreview(null)
    setMessageClosed(!refused && !sendMutation.isPending)
  }

  if (query.isPending) {
    return (
      <div className="grid gap-3 lg:grid-cols-4">
        {STAGES.map((stage) => (
          <Skeleton key={stage} className="h-48 rounded-lg" />
        ))}
      </div>
    )
  }

  if (!hasResult(query)) {
    return (
      <div className="rounded-lg border border-hairline bg-surface py-12">
        <EmptyState
          icon={Clock}
          message={t('common.loadError')}
          actionLabel={t('common.retry')}
          onAction={() => void query.refetch()}
        />
      </div>
    )
  }

  const missing = (query.data?.missing ?? []).filter((item) => matchesPerson(item, search))

  return (
    <div className="min-w-0">
      <p className="mb-3 text-sm text-muted-foreground">{t('expiry.board.trainingNote')}</p>
      {query.isError && (
        <DashboardAlert className="mb-3" message={t('common.refreshFailed')} onRetry={query.refetch} />
      )}

      {messageClosed && (
        <p role="status" className="mb-3 rounded-md bg-warning-soft px-3 py-2 text-sm text-foreground">
          {t('expiry.board.messageClosed')}
        </p>
      )}

      <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-3 lg:grid lg:grid-cols-4 lg:overflow-visible">
        {STAGES.map((stage) => {
          const list = cards.filter((card) => card.stage === stage)
          const label = t(`expiry.board.stages.${stage}`)
          const droppable = canMoveStages && stage !== 'renewed'
          return (
            <section
              key={stage}
              aria-label={label}
              data-stage={stage}
              onDragOver={(event) => {
                if (!droppable) return
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                setDragOver(stage)
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setDragOver(null)
                }
              }}
              onDrop={(event) => {
                if (!droppable) return
                event.preventDefault()
                setDragOver(null)
                const dragged = byKey.get(event.dataTransfer.getData('text/plain'))
                if (dragged) moveCard(dragged, stage)
              }}
              className={cn(
                'w-[78vw] max-w-xs shrink-0 snap-start rounded-lg bg-surface-tinted p-2 lg:w-auto lg:max-w-none',
                dragOver === stage && 'ring-2 ring-ring',
              )}
            >
              <h2 className="flex items-center justify-between gap-2 px-2 py-1.5 text-sm font-semibold text-foreground">
                <span className="min-w-0">{label}</span>
                <span className="shrink-0 font-normal tabular-nums text-muted-foreground">
                  {list.length}
                </span>
              </h2>
              <ul className="min-h-24 space-y-2">
                {list.length === 0 ? (
                  <li className="px-1 py-4 text-center text-xs text-muted-foreground">
                    {t('expiry.board.emptyColumn')}
                  </li>
                ) : (
                  list.map((card) => {
                    const key = renewalKey(card)
                    const late = card.days_remaining < 0
                    const days = Math.abs(card.days_remaining)
                    const dayLabel =
                      card.days_remaining === 0
                        ? t('expiry.board.dueToday')
                        : late
                          ? t('expiry.board.daysLate', { count: days })
                          : t('expiry.board.daysLeft', { count: days })
                    const dayTone = late
                      ? 'bg-accent-soft text-destructive-text'
                      : card.days_remaining <= 30
                        ? 'bg-warning-soft text-warning'
                        : card.stage === 'renewed'
                          ? 'bg-success-soft text-success'
                          : 'bg-surface-tinted text-muted-foreground'
                    const showNoNews =
                      (card.stage === 'told' || card.stage === 'with_authority') &&
                      (card.no_news_days ?? 0) > 7
                    const movable = canMoveStages && card.stage !== 'renewed'
                    const tellable = card.stage === 'needs_action' || card.stage === 'told'
                    const unfinished = accepted?.toldSince.get(key) === (card.stage_since ?? null)
                    const tellReason = !tellable
                      ? null
                      : !canMoveStages
                        ? 'expiry.board.needsEdit'
                        : !canBroadcast
                          ? 'expiry.board.needsBroadcast'
                          : !card.has_usable_phone
                            ? 'expiry.board.noPhone'
                            : null
                    const employeeName = pickEmployeeName(card, i18n.language)
                    return (
                      <li
                        key={key}
                        data-testid="renewal-card"
                        data-stage={card.stage}
                        draggable={movable}
                        onDragStart={(event) => {
                          if (!movable) return
                          event.dataTransfer.setData('text/plain', key)
                          event.dataTransfer.effectAllowed = 'move'
                        }}
                        onDragEnd={() => setDragOver(null)}
                        className={cn(
                          'rounded-lg border border-hairline bg-surface p-3',
                          movable && 'cursor-grab active:cursor-grabbing',
                        )}
                      >
                        <div className="flex items-start gap-2">
                          <div className="min-w-0 flex-1">
                            {canOpenEmployee ? (
                              <Link
                                to={`/employees/${encodeURIComponent(card.employee_id)}`}
                                className="inline-flex min-w-0 max-w-full items-center rounded-sm break-words text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
                              >
                                <bdi>{employeeName}</bdi>
                              </Link>
                            ) : (
                              <bdi className="block break-words text-sm font-medium">{employeeName}</bdi>
                            )}
                            <p className="text-xs text-muted-foreground">
                              {t(`expiry.docType.${card.doc_type}`)} ·{' '}
                              <bdi dir="ltr" className="font-mono">
                                {card.employee_id}
                              </bdi>
                            </p>
                          </div>
                          <span
                            className={cn(
                              'shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium tabular-nums',
                              dayTone,
                            )}
                          >
                            {dayLabel}
                          </span>
                        </div>

                        {showNoNews && (
                          <p className="mt-2 flex items-center gap-1.5 text-xs text-warning">
                            <Clock className="size-3.5 shrink-0" aria-hidden />
                            {t('expiry.board.noNews', { count: card.no_news_days ?? 0 })}
                          </p>
                        )}

                        <div className="mt-3 flex flex-wrap items-center gap-1.5">
                          {canMoveStages && unfinished && tellable && (
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              onClick={() => moveCard(card, 'told', true)}
                              disabled={stageMutation.isPending}
                            >
                              {t('expiry.board.markTold')}
                            </Button>
                          )}
                          {!unfinished && tellable && tellReason === null && (
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              onClick={() => { setMessageClosed(false); setPreview(card) }}
                              disabled={sending}
                            >
                              <MessageSquare className="size-3.5" aria-hidden />
                              {card.stage === 'needs_action'
                                ? t('expiry.board.tell')
                                : t('expiry.board.remind')}
                            </Button>
                          )}
                          {movable && (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  disabled={stageMutation.isPending}
                                >
                                  <ArrowRightLeft className="size-3.5" aria-hidden />
                                  {t('expiry.board.move')}
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent>
                                {ACTIVE_STAGES.filter((target) => target !== card.stage).map(
                                  (target) => (
                                    <DropdownMenuItem
                                      key={target}
                                      onSelect={() => moveCard(card, target)}
                                    >
                                      {t(`expiry.board.stages.${target}`)}
                                    </DropdownMenuItem>
                                  ),
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          )}
                          {/* A scan replaces an expired document only. Before that, the new date is typed. */}
                          {canMoveStages && card.stage !== 'renewed' && !(canScanRenewal && late) && (
                            <Link
                              to={`/employees/${encodeURIComponent(card.employee_id)}/edit`}
                              className={buttonVariants({ variant: 'ghost', size: 'xs' })}
                            >
                              {t('expiry.board.newDate')}
                            </Link>
                          )}
                          {canScanRenewal && late && card.stage !== 'renewed' && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() => setUpdateOpen(true)}
                            >
                              {t('expiry.board.update')}
                            </Button>
                          )}
                        </div>
                        {tellable && tellReason !== null && (
                          <p className="mt-2 text-xs text-muted-foreground">{t(tellReason)}</p>
                        )}
                      </li>
                    )
                  })
                )}
              </ul>
            </section>
          )
        })}
      </div>

      {cards.length === 0 && (
        <p className="mt-2 text-center text-sm text-muted-foreground">{t('expiry.board.noCards')}</p>
      )}

      <section
        aria-label={t('expiry.board.noDateTitle', { total: missing.length })}
        className="mt-5 rounded-lg border border-hairline bg-surface"
      >
        <header className="border-b border-hairline px-3 py-2.5 sm:px-4">
          <h2 className="text-sm font-semibold text-foreground">
            {t('expiry.board.noDateTitle', { total: missing.length })}
          </h2>
          {missing.length > 0 && (
            <p className="mt-0.5 text-xs text-muted-foreground">{t('expiry.board.noDateHint')}</p>
          )}
        </header>
        {missing.length > 0 && (
          <ul className="grid max-h-80 gap-1 overflow-y-auto p-2 sm:grid-cols-2 xl:grid-cols-3">
            {missing.map((item) => {
              const name = pickEmployeeName(item, i18n.language)
              const doc = t(`expiry.docType.${item.doc_type}`)
              const href = canMoveStages
                ? `/employees/${encodeURIComponent(item.employee_id)}/edit`
                : `/employees/${encodeURIComponent(item.employee_id)}`
              const person = (
                <span className="min-w-0">
                  <bdi className="block break-words font-medium">{name}</bdi>
                  <span className="block text-xs text-muted-foreground">
                    {doc} ·{' '}
                    <bdi dir="ltr" className="font-mono">
                      {item.employee_id}
                    </bdi>
                  </span>
                </span>
              )
              if (!canMoveStages && !canOpenEmployee) {
                return (
                  <li key={`${item.employee_id}:${item.doc_type}`} className="px-2.5 py-1.5 text-sm">
                    {person}
                  </li>
                )
              }
              return (
                <li key={`${item.employee_id}:${item.doc_type}`}>
                  <Link
                    to={href}
                    aria-label={canMoveStages ? `${t('expiry.board.addDateFor', { doc, name: bidi(name) })} · ${item.employee_id}` : undefined}
                    className="flex min-h-10 items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm text-foreground transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-[44px]"
                  >
                    {person}
                    {canMoveStages && (
                      <span className="shrink-0 text-xs font-medium text-primary">
                        {t('expiry.board.addDate')}
                      </span>
                    )}
                  </Link>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <DialogRoot
        open={messageCard !== null}
        onOpenChange={(open) => {
          if (!open && !sendMutation.isPending) setPreview(null)
        }}
      >
        {messageCard && (
          <DialogContent className="max-w-md p-5">
            <DialogHeader>
              <DialogTitle>
                {t('expiry.board.messageTitle', {
                  name: bidi(pickEmployeeName(messageCard, i18n.language)),
                })}
              </DialogTitle>
              <DialogDescription>{t('expiry.board.messageCheck')}</DialogDescription>
            </DialogHeader>
            <p
              lang={messageCard.message_language}
              dir={messageCard.message_language === 'ar' ? 'rtl' : 'ltr'}
              className="my-4 whitespace-pre-wrap rounded-md bg-surface-tinted p-3 text-sm leading-7 text-foreground"
            >
              {messageCard.message_text}
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setPreview(null)}
                disabled={sendMutation.isPending}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                onClick={() => sendMutation.mutate(messageCard)}
                disabled={sendMutation.isPending}
                aria-busy={sendMutation.isPending || undefined}
              >
                {t('expiry.board.send')}
              </Button>
            </div>
          </DialogContent>
        )}
      </DialogRoot>
      {canScanRenewal && (
        <BulkRenewal trigger={false} open={updateOpen} onOpenChange={setUpdateOpen} />
      )}
    </div>
  )
}
