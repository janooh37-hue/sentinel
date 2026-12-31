import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive, CheckCheck, ChevronDown, Mail, MailOpen, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { request } from '@/lib/api'
import type { components } from '@/lib/api.types'
import { useAuth } from '@/lib/authContext'
import { toast } from '@/lib/toast'
import { FolderActions } from '../folders/FolderActions'

type Request = components['schemas']['LedgerBulkRequest']
type Selection = components['schemas']['LedgerBulkSelection']
type Options = components['schemas']['LedgerBulkOptions']
type Result = components['schemas']['LedgerBulkResult']
type Action = Request['action']

interface Props {
  kind: Selection['kind']
  ids: number[]
  onChange: () => void
  department?: string | null
  /** False when the person has no department folder to file into. */
  canFile?: boolean
}

const icons = {
  read: MailOpen, unread: Mail, archive: Archive, restore: RotateCcw,
  complete: CheckCheck, archive_department: Archive, restore_department: RotateCcw,
} satisfies Record<Action, typeof Archive>

function* batches(ids: number[]) {
  if (ids.length <= 100) {
    yield ids
  } else {
    for (let i = 0; i < ids.length; i += 100) yield ids.slice(i, i + 100)
  }
}

async function apply(action: Action, selection: Selection) {
  const result: Result = { changed: [], skipped: [] }
  for (const ids of batches(selection.ids)) {
    try {
      const batch = await request<Result>('POST', '/book-post/tasks/bulk', { ...selection, ids, action } satisfies Request)
      result.changed.push(...batch.changed)
      result.skipped.push(...batch.skipped)
    } catch {
      // Earlier batches can already be committed. Never retry a request with an unknown outcome.
      return { ...result, unconfirmed: selection.ids.length - result.changed.length - result.skipped.length }
    }
  }
  return { ...result, unconfirmed: 0 }
}

export function BulkActions({ kind, ids, onChange, department, canFile = true }: Props) {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.tasks' })
  const { user } = useAuth()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const selection: Selection = { kind, ids, department: department ?? null }
  const options = useQuery({
    queryKey: ['ld-task-options', user?.id, selection],
    queryFn: async ({ signal }) => {
      const menus = await Promise.all(Array.from(batches(ids), (batch) =>
        request<Options>('POST', '/book-post/tasks/bulk/options', { ...selection, ids: batch }, signal),
      ))
      return Array.from(new Set(menus.flatMap((menu) => menu.actions)))
    },
    enabled: open && ids.length > 0,
    retry: false,
    gcTime: 0,
  })
  const mutation = useMutation({
    mutationFn: (action: Action) => apply(action, selection),
    onSuccess: (result) => {
      const reasons = new Map<Result['skipped'][number]['reason'], number>()
      for (const skip of result.skipped) reasons.set(skip.reason, (reasons.get(skip.reason) ?? 0) + 1)
      const description = Array.from(reasons, ([reason, count]) => t(`skip.${reason}`, { count }))
      if (result.unconfirmed) description.push(t('unconfirmed', { count: result.unconfirmed }))
      const summary = t('bulkSummary', { updated: result.changed.length, skipped: result.skipped.length })
      if (description.length) toast.warning(summary, { description: description.join('\n'), duration: 8000 })
      else toast.success(summary)
      void qc.invalidateQueries({ queryKey: ['ld-task-options', user?.id] })
      void qc.invalidateQueries({ queryKey: ['ld-tasks', user?.id] })
      onChange()
    },
  })
  if (!ids.length) return null

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1" aria-busy={mutation.isPending}>
      <span className="text-xs font-medium tabular-nums text-muted-foreground">{t('selected', { count: ids.length })}</span>
      <DropdownMenu dir={i18n.dir()} open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="sm" variant="outline" disabled={mutation.isPending}>
            {t(mutation.isPending ? 'applying' : 'selectionActions')}
            <ChevronDown className="size-4" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          {options.isPending ? (
            <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">{t('loadingActions')}</p>
          ) : options.isError ? (
            <DropdownMenuItem onSelect={(event) => { event.preventDefault(); void options.refetch() }}>{t('retryOptions')}</DropdownMenuItem>
          ) : !options.data?.length ? (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">{t('noSelectionActions')}</p>
          ) : options.data.map((action) => {
            const Icon = icons[action]
            return (
              <DropdownMenuItem key={action} onSelect={() => mutation.mutate(action)}>
                <Icon className="size-4 shrink-0" aria-hidden />
                {t(`bulkAction.${action}`)}
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      {canFile && <FolderActions kind={kind} ids={ids} onChange={onChange} />}
    </div>
  )
}
