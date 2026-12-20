import { lazy, Suspense, useRef, useState } from 'react'
import { ClipboardCheck, Ellipsis, FilePenLine } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import type { PostDetail, PostPerson } from './postApi'
import { RouteDecisionDialog, type RouteDecision } from './RouteDecisionDialog'

const ReviewEditor = lazy(() => import('./PostCompose').then((module) => ({ default: module.PostReviewEditor })))

export function PostReviewActions({ post, people, busy = false, onChange }: {
  post: PostDetail
  people?: PostPerson[]
  busy?: boolean
  onChange: () => void
}): React.JSX.Element | null {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.review' })
  const [decision, setDecision] = useState<{ action: RouteDecision; revision: number } | null>(null)
  const [editing, setEditing] = useState(false)
  const moreButton = useRef<HTMLButtonElement>(null)
  const approveButton = useRef<HTMLButtonElement>(null)
  const { permissions: allowed } = post
  const canApprove = allowed.approve && !allowed.approval_blocked
  const actions: { action: RouteDecision; show: boolean }[] = [
    { action: 'return', show: allowed.return_for_correction },
    { action: 'reject', show: allowed.reject },
    { action: 'note', show: allowed.note },
    { action: 'reassign', show: allowed.reassign },
    { action: 'remind', show: allowed.remind },
    { action: 'recall', show: allowed.recall && !post.tracking.some((row) => row.post_id === post.id && row.can_recall) },
    { action: 'emergency_recall', show: allowed.emergency_recall },
  ]
  const picked = actions.find(({ action }) => action === decision?.action)
  const visible = allowed.edit || actions.some(({ show }) => show)
  if (!canApprove && !visible) return null
  return (
    <>
      {canApprove && (
        <Button
          ref={approveButton}
          type="button"
          size="sm"
          className="h-auto min-h-11 whitespace-normal py-2"
          disabled={busy}
          onClick={() => setDecision({ action: 'approve', revision: post.revision })}
        >
          <ClipboardCheck className="size-4 shrink-0" aria-hidden />{t('openApproval')}
        </Button>
      )}
      {visible && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button ref={moreButton} type="button" variant="ghost" size="icon" className="size-11" disabled={busy} aria-label={t('more')}>
              <Ellipsis className="size-5" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {allowed.edit && (
              <DropdownMenuItem className="min-h-11" onSelect={() => setEditing(true)}>
                <FilePenLine className="size-4 shrink-0" aria-hidden />{t('edit')}
              </DropdownMenuItem>
            )}
            {actions.filter(({ show }) => show).map(({ action }) => (
              <DropdownMenuItem
                key={action}
                className="min-h-11"
                variant={action === 'reject' || action === 'emergency_recall' ? 'danger' : 'default'}
                onSelect={() => setDecision({ action, revision: post.revision })}
              >
                {t(action)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {decision && (decision.action === 'approve' ? canApprove : picked?.show) && (
        <RouteDecisionDialog
          action={decision.action}
          id={post.id}
          revision={decision.revision}
          currentRevision={post.revision}
          post={post}
          people={people}
          returnFocusRef={decision.action === 'approve' ? approveButton : moreButton}
          onChange={onChange}
          onClose={() => setDecision(null)}
        />
      )}
      {editing && allowed.edit && (
        <DialogRoot open>
          <DialogContent
            hideClose
            returnFocusRef={moreButton}
            onEscapeKeyDown={(event) => event.preventDefault()}
            onPointerDownOutside={(event) => event.preventDefault()}
            className="h-[min(52rem,calc(100dvh-2rem-var(--safe-top)-var(--safe-bottom)))] max-w-4xl overflow-hidden"
          >
            <DialogTitle className="sr-only">{t('edit')}</DialogTitle>
            <DialogDescription className="sr-only">{t('editHelp')}</DialogDescription>
            <Suspense fallback={<p role="status" className="p-4 text-sm text-muted-foreground">{t('loading')}</p>}>
              <ReviewEditor post={post} onClose={() => setEditing(false)} onChange={onChange} />
            </Suspense>
          </DialogContent>
        </DialogRoot>
      )}
    </>
  )
}
