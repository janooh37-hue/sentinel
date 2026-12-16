import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ArrowRight } from 'lucide-react'

import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_PRIORITIES,
  FEEDBACK_SOLUTIONS_KEY,
  FEEDBACK_STATUSES,
  OWNER_CLOSURE_REASONS,
  feedbackApi,
  type FeedbackInboxDetail,
  type FeedbackRelated,
  type FeedbackStatus,
  type FeedbackStatusChange,
} from '@/lib/feedback'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { NATIVE_SELECT } from '@/components/ui/native-select'

import { InboxSection } from './InboxSection'
import { inboxDetailKey, inboxStatusText, statusLabel, type OwnerClosureReason } from './inboxModel'
import { useInboxMutation } from './useInboxMutation'

const SELECT = `${NATIVE_SELECT} w-full pointer-coarse:min-h-[44px]`
const MAX_RELATED = 100

type Triage = Parameters<typeof feedbackApi.triage>[1]
type StatusRow = Pick<FeedbackRelated, 'id' | 'ref' | 'status' | 'closure_reason' | 'version'>
type StatusPreview = { payload: FeedbackStatusChange; affected: StatusRow[] }

export function TriageControl({ detail }: { detail: FeedbackInboxDetail }): React.JSX.Element {
  const { t } = useTranslation()
  const [categoryDraft, setCategory] = useState<Triage['category'] | null>(null)
  const [priorityDraft, setPriority] = useState<Triage['priority'] | null>(null)
  const category = categoryDraft ?? detail.category
  const priority = priorityDraft ?? detail.priority
  const changed = category !== detail.category || priority !== detail.priority
  const mutation = useInboxMutation(
    detail.id,
    (payload: Triage) => feedbackApi.triage(detail.id, payload),
    () => {
      setCategory(null)
      setPriority(null)
      toast.success(t('feedback.queue.triage.saved'))
    },
  )

  return (
    <InboxSection title={t('feedback.queue.triage.title')}>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (changed && !mutation.isPending) mutation.mutate({ category, priority, version: detail.version })
        }}
      >
        <label className="flex min-w-28 flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
          {t('feedback.queue.category')}
          <select
            value={category}
            className={SELECT}
            disabled={mutation.isPending}
            onChange={(event) => setCategory(FEEDBACK_CATEGORIES.find((value) => value === event.target.value) ?? detail.category)}
          >
            {FEEDBACK_CATEGORIES.map((value) => <option key={value} value={value}>{t(`feedback.category.${value}`)}</option>)}
          </select>
        </label>
        <label className="flex min-w-28 flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
          {t('feedback.queue.priority')}
          <select
            value={priority}
            className={SELECT}
            disabled={mutation.isPending}
            onChange={(event) => setPriority(FEEDBACK_PRIORITIES.find((value) => value === event.target.value) ?? detail.priority)}
          >
            {FEEDBACK_PRIORITIES.map((value) => <option key={value} value={value}>{t(`feedback.priority.${value}`)}</option>)}
          </select>
        </label>
        <Button type="submit" variant="secondary" disabled={!changed || mutation.isPending}>
          {t('feedback.queue.triage.save')}
        </Button>
      </form>
    </InboxSection>
  )
}

export function StatusControl({ detail }: { detail: FeedbackInboxDetail }): React.JSX.Element {
  const { t } = useTranslation()
  const client = useQueryClient()
  const reviewButton = useRef<HTMLButtonElement>(null)
  const [statusDraft, setStatus] = useState<FeedbackStatus | null>(null)
  const [reasonDraft, setReason] = useState<OwnerClosureReason | '' | null>(null)
  const status = statusDraft ?? detail.status
  const reason = reasonDraft ?? OWNER_CLOSURE_REASONS.find((value) => value === detail.closure_reason) ?? ''
  const [selected, setSelected] = useState<readonly number[]>([])
  const [preview, setPreview] = useState<StatusPreview | null>(null)
  const mutation = useInboxMutation(
    detail.id,
    (payload: FeedbackStatusChange) => feedbackApi.setInboxStatus(detail.id, payload),
    (payload) => {
      for (const target of payload.related ?? []) {
        void client.invalidateQueries({ queryKey: inboxDetailKey(target.id), exact: true })
      }
      void client.invalidateQueries({ queryKey: FEEDBACK_SOLUTIONS_KEY })
      setStatus(null)
      setReason(null)
      setSelected([])
      toast.success(t('feedback.inbox.status.saved'))
    },
  )
  const closing = status === 'closed'
  const closureReason = closing && reason !== '' ? reason : null
  const needsReason = closing && closureReason === null
  const changes = (row: StatusRow): boolean => status !== row.status || closureReason !== row.closure_reason
  const candidates = detail.related.filter(changes)
  const related = candidates.filter((row) => selected.includes(row.id))
  const affected = changes(detail) ? [detail, ...related] : related
  const atLimit = related.length >= MAX_RELATED

  return (
    <InboxSection title={t('feedback.inbox.status.title')}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (needsReason || affected.length === 0 || mutation.isPending) return
          const payload = { status, closure_reason: closureReason, version: detail.version }
          if (related.length === 0) mutation.mutate(payload)
          else setPreview({ payload: { ...payload, related: related.map(({ id, version }) => ({ id, version })) }, affected })
        }}
      >
        <div className="flex flex-wrap gap-3">
          <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
            {t('feedback.inbox.status.label')}
            <select
              className={SELECT}
              value={status}
              disabled={mutation.isPending}
              onChange={(event) => {
                setStatus(FEEDBACK_STATUSES.find((value) => value === event.target.value) ?? detail.status)
                setSelected([])
              }}
            >
              {FEEDBACK_STATUSES.map((value) => <option key={value} value={value}>{inboxStatusText(t, value)}</option>)}
            </select>
          </label>
          {closing && (
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
              {t('feedback.inbox.status.reason')}
              <select
                className={SELECT}
                value={reason}
                required
                disabled={mutation.isPending}
                aria-invalid={needsReason}
                aria-describedby={needsReason ? `feedback-reason-${detail.id}` : undefined}
                onChange={(event) => {
                  setReason(OWNER_CLOSURE_REASONS.find((value) => value === event.target.value) ?? '')
                  setSelected([])
                }}
              >
                <option value="">{t('feedback.inbox.status.reasonPlaceholder')}</option>
                {OWNER_CLOSURE_REASONS.map((value) => <option key={value} value={value}>{t(`feedback.closure.${value}`)}</option>)}
              </select>
            </label>
          )}
        </div>
        {needsReason && (
          <p id={`feedback-reason-${detail.id}`} className="text-xs text-warning">
            {t('feedback.inbox.status.reasonRequired')}
          </p>
        )}
        {!needsReason && candidates.length > 0 && (
          <details className="rounded-lg border border-hairline px-3">
            <summary className="cursor-pointer rounded-md py-2.5 text-sm font-medium text-foreground pointer-coarse:min-h-[44px]">
              {t('feedback.queue.bulk.select')}
            </summary>
            <p className="pb-2 text-xs text-muted-foreground">{t('feedback.queue.bulk.hint')}</p>
            <div className="max-h-56 overflow-y-auto overscroll-contain pb-2">
              {candidates.map((row) => {
                const checked = selected.includes(row.id)
                return (
                  <label key={row.id} className="flex min-h-[44px] cursor-pointer items-center gap-2 border-t border-hairline py-2 text-sm">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-primary"
                      checked={checked}
                      disabled={mutation.isPending || (!checked && atLimit)}
                      onChange={(event) => {
                        const currentIds = related.map(({ id }) => id)
                        setSelected(event.target.checked ? [...currentIds, row.id] : currentIds.filter((id) => id !== row.id))
                      }}
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                        <bdi dir="ltr" className="font-mono font-semibold text-foreground">{row.ref}</bdi>
                        {statusLabel(t, row.status, row.closure_reason)}
                      </span>
                      <bdi className="[overflow-wrap:anywhere]">{row.summary}</bdi>
                    </span>
                  </label>
                )
              })}
            </div>
            {atLimit && <p className="pb-3 text-xs text-muted-foreground">{t('feedback.queue.bulk.limit', { limit: MAX_RELATED })}</p>}
          </details>
        )}
        <Button
          ref={reviewButton}
          type="submit"
          className="self-end"
          disabled={needsReason || affected.length === 0 || mutation.isPending}
        >
          {related.length > 0 ? t('feedback.queue.bulk.review') : t('feedback.inbox.status.save')}
        </Button>
      </form>
      <ConfirmDialog
        open={preview !== null}
        onOpenChange={(open) => { if (!open) setPreview(null) }}
        returnFocusRef={reviewButton}
        title={t('feedback.queue.bulk.title')}
        confirmLabel={t('feedback.queue.bulk.confirm')}
        onConfirm={() => { if (preview) mutation.mutate(preview.payload) }}
        description={preview && (
          <>
            <p>{t('feedback.queue.bulk.previewHint')}</p>
            <ul className="max-h-[40vh] divide-y divide-hairline overflow-y-auto overscroll-contain">
              {preview.affected.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center gap-1.5 py-2">
                  <bdi dir="ltr" className="font-mono font-semibold text-foreground">{row.ref}</bdi>
                  <span>{statusLabel(t, row.status, row.closure_reason)}</span>
                  <ArrowRight className="size-3 shrink-0 rtl:rotate-180" aria-hidden />
                  <span className="font-medium text-foreground">{statusLabel(t, preview.payload.status, preview.payload.closure_reason ?? null)}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      />
    </InboxSection>
  )
}
