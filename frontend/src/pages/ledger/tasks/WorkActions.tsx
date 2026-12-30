import { useId, useRef, useState, type RefObject } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive, Check, Ellipsis, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { ApiError, request } from '@/lib/api'
import type { components } from '@/lib/api.types'
import { useAuth } from '@/lib/authContext'
import { pickEmployeeName } from '@/lib/employeeName'
import { parseUtcMs } from '@/lib/time'
import { useUrlOverlay } from '@/lib/urlState'
import { departmentLabel, useLedgerDirectory } from '../org/directory'

type Work = components['schemas']['LedgerWorkRead']
type DepartmentWork = Work['departments'][number]
type Transition = components['schemas']['LedgerWorkAction']
type Person = NonNullable<DepartmentWork['handler']>

type WorkRequest = { transition: Transition } | { archive: boolean }

interface Props {
  postId: number
  onChange: () => void
}

const completionTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Dubai',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

export function WorkActions(props: Props) {
  return <WorkPanel key={props.postId} {...props} />
}

function WorkPanel({ postId, onChange }: Props) {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.tasks' })
  const { user } = useAuth()
  const qc = useQueryClient()
  const directory = useLedgerDirectory()
  const heading = useId()
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const overlay = useUrlOverlay('post')
  const queryKey = ['ld-tasks', user?.id, postId] as const
  const endpoint = `/book-post/tasks/${postId}`
  const work = useQuery({
    queryKey,
    queryFn: ({ signal }) => request<Work>('GET', endpoint, undefined, signal),
    retry: false,
    gcTime: 0,
    refetchInterval: 15_000,
  })
  const [assignDepartment, setAssignDepartment] = useState<string | null>(null)
  const mutation = useMutation({
    mutationFn: (action: WorkRequest) => 'transition' in action
      ? request<Work>('POST', `${endpoint}/action`, action.transition)
      : request<Work>('POST', `${endpoint}/archive`, { value: action.archive }),
    onSuccess: (data) => {
      qc.setQueryData(queryKey, data)
      setAssignDepartment(null)
      onChange()
    },
    onError: (error) => {
      if (error instanceof ApiError && [403, 404, 409].includes(error.status)) {
        setAssignDepartment(null)
        void qc.invalidateQueries({ queryKey })
      }
    },
  })
  if (work.error instanceof ApiError && [401, 403, 404].includes(work.error.status)) return null
  if (work.isPending) return <Skeleton className="mx-4 my-2 h-7 w-36 shrink-0" />
  if (!work.data) {
    return (
      <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline px-4 py-1.5 text-sm">
        <span>{t('loadError')}</span>
        <Button type="button" size="sm" variant="ghost" onClick={() => void work.refetch()}>{t('retry')}</Button>
      </div>
    )
  }
  const { departments, personal_archive_action: personal } = work.data
  if (!departments.length && !personal) return null
  const name = (person: Person) => pickEmployeeName({ name_en: person.name, name_ar: person.name_ar }, i18n.language)
  const label = (department: string) => departmentLabel(directory.data, department, i18n.language)
  const assignment = departments.find((row) => row.department === assignDepartment && row.actions.includes('assign'))
  const transition = (row: DepartmentWork, action: Transition['action'], handlerId?: number) => {
    mutation.mutate({ transition: { department: row.department, revision: row.revision, action, handler_id: handlerId } })
  }
  const error = mutation.error
  const conflict = error instanceof ApiError && error.code === 'LEDGER_WORK_CHANGED'
  const changedDepartment = mutation.variables && 'transition' in mutation.variables
    ? mutation.variables.transition.department
    : null
  const winnerId = conflict ? error.details.handler_id : null
  const changed = departments.find((row) => row.department === changedDepartment)
  const winning = typeof winnerId === 'number' && changed
    ? changed.handler?.id === winnerId ? changed.handler : changed.candidates.find((person) => person.id === winnerId)
    : null

  return (
    <section ref={returnFocusRef} tabIndex={-1} aria-labelledby={heading} className={departments.length ? 'shrink-0 border-b border-hairline bg-surface-raised text-sm' : 'shrink-0 text-sm'}>
      <div className={departments.length ? 'flex min-w-0 flex-wrap items-center justify-between gap-x-3 px-3 py-1 sm:px-5' : undefined}>
        <h2 id={heading} className={departments.length ? 'font-semibold' : 'sr-only'}>{t('title')}</h2>
        {personal && (
          <Button type="button" variant="ghost" size="sm" className={departments.length ? 'ms-auto' : 'max-sm:w-11 max-sm:px-0'} disabled={mutation.isPending}
            onClick={() => mutation.mutate({ archive: personal === 'archive' })}>
            {personal === 'archive' ? <Archive className="size-4" aria-hidden /> : <RotateCcw className="size-4 rtl:-scale-x-100" aria-hidden />}
            <span className={departments.length ? undefined : 'max-sm:sr-only'}>{t(personal === 'archive' ? 'personalArchive' : 'personalRestore')}</span>
          </Button>
        )}
      </div>
      {!!departments.length && (
        <ul className="max-h-[min(15rem,32dvh)] divide-y divide-hairline overflow-y-auto px-3 sm:px-5">
          {departments.map((row) => {
            const primary = row.actions.find((action) => action === 'claim' || action === 'start' || action === 'complete')
            const extra = row.actions.filter((action) => action !== primary && (action !== 'assign' || row.candidates.length > 0))
            return (
              <li key={row.department} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2">
                    <bdi className="font-medium">{label(row.department)}</bdi>
                    <span aria-live="polite" className={row.state === 'completed' && !row.archived_at ? 'font-medium text-success' : 'text-muted-foreground'}>
                      {t(`state.${row.archived_at ? 'archived' : row.state}`)}
                    </span>
                  </div>
                  {row.handler && <p className="text-xs text-muted-foreground">{t('handler')}{' '}<bdi>{name(row.handler)}</bdi></p>}
                  {row.completed_by && row.completed_at && (
                    <p className="flex flex-wrap gap-x-1 text-xs text-muted-foreground">
                      <span>{t('completedBy')}{' '}<bdi>{name(row.completed_by)}</bdi></span>
                      <time dateTime={row.completed_at} dir="ltr" className="tabular-nums">{completionTime.format(parseUtcMs(row.completed_at))}</time>
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  {row.latest_post_id !== null && (
                    <Button type="button" variant="link" size="sm" onClick={() => overlay.open(String(row.latest_post_id))}>{t('openLatest')}</Button>
                  )}
                  {primary && (
                    <Button type="button" variant="outline" size="sm" disabled={mutation.isPending} onClick={() => transition(row, primary)}>
                      {primary === 'complete' && <Check className="size-4" aria-hidden />}
                      {t(`workAction.${primary}`)}
                    </Button>
                  )}
                  {!!extra.length && (
                    <DropdownMenu dir={i18n.dir()}>
                      <DropdownMenuTrigger asChild>
                        <Button type="button" variant="ghost" size="icon-sm" disabled={mutation.isPending}
                          aria-label={t('departmentActions', { department: label(row.department) })}>
                          <Ellipsis className="size-4" aria-hidden />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent>
                        {extra.map((action) => (
                          <DropdownMenuItem key={action} onSelect={() => action === 'assign' ? setAssignDepartment(row.department) : transition(row, action)}>
                            {t(`workAction.${action}`)}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {error && <p role="alert" className="px-3 py-2 text-sm text-destructive-text sm:px-5">
        {winning ? <>{t('claimTaken')}{' '}<bdi>{name(winning)}</bdi></>
          : t(conflict ? 'changed' : error instanceof ApiError && error.code === 'LEDGER_HANDLER_INELIGIBLE' ? 'ineligibleHandler' : 'saveError')}
      </p>}
      {assignment && (
        <Assignment key={assignment.department} row={assignment} name={name} pending={mutation.isPending} returnFocusRef={returnFocusRef}
          failed={mutation.isError} onClose={() => { setAssignDepartment(null); mutation.reset() }}
          onAssign={(id) => transition(assignment, 'assign', id)} />
      )}
    </section>
  )
}

function Assignment({ row, name, pending, failed, returnFocusRef, onClose, onAssign }: {
  row: DepartmentWork
  name: (person: Person) => string
  pending: boolean
  failed: boolean
  returnFocusRef: RefObject<HTMLElement | null>
  onClose: () => void
  onAssign: (id: number) => void
}) {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.tasks' })
  const select = useId()
  const [handler, setHandler] = useState('')
  const selected = row.candidates.find((person) => String(person.id) === handler)
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open && !pending) onClose() }}>
      <DialogContent returnFocusRef={returnFocusRef} hideClose>
        <DialogHeader>
          <DialogTitle>{t('workAction.assign')}</DialogTitle>
          <DialogDescription>{t('assignDescription')}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); if (selected) onAssign(selected.id) }}>
          <label htmlFor={select} className="text-sm font-medium">{t('handlerField')}</label>
          <select id={select} value={handler} onChange={(event) => setHandler(event.target.value)} disabled={pending}
            className="h-10 min-w-0 rounded-md border border-border bg-surface px-3 text-sm pointer-coarse:min-h-[44px]">
            <option value="">{t('chooseHandler')}</option>
            {row.candidates.map((person) => <option key={person.id} value={person.id}>{name(person)}</option>)}
          </select>
          {failed && <p role="alert" className="text-sm text-destructive-text">{t('saveError')}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>{t('cancel')}</Button>
            <Button type="submit" disabled={!selected || pending}>{t('assignConfirm')}</Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  )
}
