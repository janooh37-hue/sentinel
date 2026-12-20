import { useId, useRef, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { CheckCheck, Loader2, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { cn } from '@/lib/utils'

import { PostReaderPerson, PostReaderTime } from './PostReaderFields'
import { postApi, type PostTrack } from './postApi'

type RecallScope = 'selected' | 'all'

interface DeliveryGroup {
  first: PostTrack
  rows: PostTrack[]
}

export function PostReaderTracking({
  tracking,
  onChange,
  hideTitle = false,
}: {
  tracking: PostTrack[]
  onChange: () => void
  hideTitle?: boolean
}): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  const headingId = useId()
  const groups = new Map<number, DeliveryGroup>()
  for (const row of tracking) {
    const group = groups.get(row.post_id)
    if (group) group.rows.push(row)
    else groups.set(row.post_id, { first: row, rows: [row] })
  }

  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} className={hideTitle ? 'sr-only' : 'mb-2 text-sm font-semibold'}>
        {t('tracking')}
      </h3>
      <ol className="divide-y divide-hairline">
        {Array.from(groups.values(), (group) => (
          <TrackingGroup
            key={group.first.post_id}
            group={group}
            parent={groups.get(group.first.parent_id ?? 0)?.first.ref}
            onChange={onChange}
          />
        ))}
      </ol>
    </section>
  )
}

function TrackingGroup({
  group: { first, rows },
  parent,
  onChange,
}: {
  group: DeliveryGroup
  parent?: string
  onChange: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  const [picked, setPicked] = useState<Set<number>>(() => new Set())
  const [confirmation, setConfirmation] = useState<RecallScope | null>(null)
  const returnFocusRef = useRef<HTMLButtonElement | null>(null)
  const recall = useMutation({
    mutationFn: (ids: number[]) => postApi.recall(first.post_id, ids),
    onSuccess: () => {
      setPicked(new Set())
      onChange()
    },
  })
  const recallable = rows.filter((row) => row.can_recall)
  const selected = recallable.filter((row) => picked.has(row.recipient.id))
  const canRecall = recallable.length > 0

  return (
    <li className="py-3">
      <header className="space-y-1 [overflow-wrap:anywhere]">
        <h4 className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm font-semibold">
          <span>{t(`kind.${first.kind}`)}</span>
          <bdi dir="ltr" className="font-mono text-xs font-normal text-muted-foreground tabular-nums">
            {first.ref}
          </bdi>
        </h4>
        {parent && (
          <p className="text-xs text-muted-foreground">
            {t(first.kind === 'forward' ? 'forwardedFrom' : 'inReplyTo')}{' '}
            <bdi className="font-mono" dir="ltr">
              {parent}
            </bdi>
          </p>
        )}
        <p className="text-sm text-muted-foreground">
          {t('from')} <PostReaderPerson person={first.sender} language={i18n.language} />
        </p>
        <p className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
          <span>{t('sentAt')}</span> <PostReaderTime at={first.sent_at} />
        </p>
        {first.note && (
          <div className="mt-2 space-y-0.5 text-xs">
            <p className="text-muted-foreground">{t('forwardingNote')}</p>
            <p dir="auto" className="whitespace-pre-wrap">
              {first.note}
            </p>
          </div>
        )}
      </header>
      <ul className="mt-3 space-y-3 border-s border-border ps-3">
        {rows.map((row) => (
          <DeliveryRow
            key={row.recipient.id}
            row={row}
            selected={picked.has(row.recipient.id)}
            disabled={recall.isPending}
            onPick={(checked) =>
              setPicked((previous) => {
                const next = new Set(previous)
                if (checked) next.add(row.recipient.id)
                else next.delete(row.recipient.id)
                return next
              })
            }
          />
        ))}
      </ul>
      {canRecall && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-[44px]"
            disabled={selected.length === 0 || recall.isPending}
            onClick={(event) => {
              returnFocusRef.current = event.currentTarget
              setConfirmation('selected')
            }}
          >
            {t('recallSelected')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-[44px]"
            disabled={recall.isPending}
            onClick={(event) => {
              returnFocusRef.current = event.currentTarget
              setConfirmation('all')
            }}
          >
            <RotateCcw className="size-3.5 shrink-0" aria-hidden="true" />
            {t('recallAll')}
          </Button>
          {recall.isPending && (
            <span role="status" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
              {t('recalling')}
            </span>
          )}
          <ConfirmDialog
            open={confirmation === 'all' || (confirmation === 'selected' && selected.length > 0)}
            onOpenChange={(open) => {
              if (!open) setConfirmation(null)
            }}
            returnFocusRef={returnFocusRef}
            destructive
            title={t(confirmation === 'all' ? 'recallAllTitle' : 'recallSelectedTitle')}
            description={
              <>
                <p>
                  <bdi dir="ltr" className="font-mono tabular-nums">
                    {first.ref}
                  </bdi>
                </p>
                <p>{t('recallCascade')}</p>
              </>
            }
            confirmLabel={t(confirmation === 'all' ? 'recallAll' : 'recallSelected')}
            onConfirm={() => {
              if (confirmation === 'all') recall.mutate([])
              else if (confirmation === 'selected' && selected.length)
                recall.mutate(selected.map((row) => row.recipient.id))
            }}
          />
        </div>
      )}
      {recall.isError && (
        <p role="alert" className="mt-2 text-xs text-destructive-text">
          {t('recallError')}
        </p>
      )}
    </li>
  )
}

function DeliveryRow({
  row,
  selected,
  disabled,
  onPick,
}: {
  row: PostTrack
  selected: boolean
  disabled: boolean
  onPick: (checked: boolean) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  const { recipient, read_at, done_at, revoked_at, views, can_recall } = row
  const status = revoked_at ? 'recalled' : done_at ? 'done' : read_at ? 'opened' : 'unopened'
  const name = <PostReaderPerson person={recipient} language={i18n.language} />

  return (
    <li>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2">
        {can_recall ? (
          <label className="flex min-h-[44px] min-w-0 cursor-pointer items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-primary"
              checked={selected}
              disabled={disabled}
              onChange={(event) => onPick(event.currentTarget.checked)}
            />
            <span className="sr-only">{t('selectForRecall')} </span>
            {name}
          </label>
        ) : (
          <span className="text-sm font-medium">{name}</span>
        )}
        <span
          className={cn(
            'inline-flex items-center gap-1 text-xs font-medium',
            status === 'done' ? 'text-success' : 'text-muted-foreground',
          )}
        >
          {status === 'done' && <CheckCheck className="size-3.5 shrink-0" aria-hidden="true" />}
          {t(`status.${status}`)}
        </span>
      </div>
      {(read_at || done_at || revoked_at) && (
        <dl className="mt-1 space-y-1 text-xs text-muted-foreground">
          {read_at && <DeliveryTime label={t('openedAt')} at={read_at} />}
          {done_at && <DeliveryTime label={t('doneAt')} at={done_at} />}
          {revoked_at && <DeliveryTime label={t('recalledAt')} at={revoked_at} />}
        </dl>
      )}
      {views.length > 0 && (
        <dl className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <dt>{t('viewTimes')}</dt>
          <dd>
            <ol className="space-y-0.5">
              {views.map((view, index) => (
                <li key={`${view.viewed_at}:${index}`} className="flex flex-wrap items-baseline gap-x-2">
                  {view.document && (
                    <span className="font-medium">
                      {t('documentView')}{' '}
                      {view.book_ref && (
                        <bdi dir="ltr" className="font-mono">
                          {view.book_ref}
                        </bdi>
                      )}
                    </span>
                  )}
                  <PostReaderTime at={view.viewed_at} />
                </li>
              ))}
            </ol>
          </dd>
        </dl>
      )}
    </li>
  )
}

function DeliveryTime({ label, at }: { label: string; at: string }): React.JSX.Element {
  return (
    <div className="flex flex-wrap gap-x-2">
      <dt>{label}</dt>
      <dd>
        <PostReaderTime at={at} />
      </dd>
    </div>
  )
}
