/**
 * Add many employees from one list: paste or upload it, fix and review, add.
 *
 * The server reads and checks every version of the list and nothing is saved
 * until the last step. The list lives only in this page, so leaving asks first.
 */
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useBeforeUnload, useBlocker } from 'react-router-dom'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { ApiError, api, apiErrorMessage, type EmployeeBulkRead, type EmployeeBulkRow } from '@/lib/api'
import { toast } from '@/lib/toast'
import { BulkListInput } from './BulkListInput'
import { BulkReview } from './BulkReview'

const LIST_ERRORS = new Set([
  'EMPLOYEE_LIST_TOO_LONG', 'EMPLOYEE_LIST_EMPTY', 'EMPLOYEE_LIST_UNREADABLE', 'EMPLOYEE_LIST_FILE_TOO_LARGE', 'EMPLOYEE_LIST_NOT_READY',
])

export function BulkAddEmployees({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [list, setList] = useState<EmployeeBulkRead | null>(null)
  const [added, setAdded] = useState(0)
  const [discarding, setDiscarding] = useState<'restart' | 'close' | null>(null)
  const leaving = useRef(false)
  const latest = useRef<readonly EmployeeBulkRow[]>([])
  const [openRow, setOpenRow] = useState<number | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  const errorText = (error: unknown): string | null => error == null ? null
    : error instanceof ApiError && LIST_ERRORS.has(error.code) ? t(`employees.bulk.error.${error.code}`) : apiErrorMessage(error)

  /** Drops the list with every trace of its last check, so the next one starts clean. */
  function clear(): void {
    check.reset()
    save.reset()
    setAdded(0)
    setOpenRow(null)
    setDiscarding(null)
    setList(null)
  }

  const read = useMutation({
    mutationFn: (source: string | File) => typeof source === 'string' ? api.readEmployeeList(source) : api.uploadEmployeeList(source),
    onSuccess: (data) => { clear(); setList(data) },
  })
  const check = useMutation({
    mutationFn: api.checkEmployeeList,
    // Boxes stay open during a check, so an older answer must not undo a newer change.
    onSuccess: ({ rows }, sent) => { if (sent === latest.current) setList((current) => current && { ...current, rows }) },
  })
  const save = useMutation({
    mutationFn: api.addEmployeeList,
    onSuccess: (result, sent) => {
      void qc.invalidateQueries({ predicate: ({ queryKey }) => queryKey.some((part) => typeof part === 'string' && /employee|dashboard|timesheet/.test(part)) })
      setAdded((total) => total + result.added.length)
      toast.success(t('employees.bulk.added', { count: result.added.length }))
      if (result.skipped.length > 0) toast.info(t('employees.bulk.skipped', { count: result.skipped.length }))
      const sentRows = new Set(sent.map(({ row }) => row))
      setList((current) => {
        const rows = current?.rows.filter((row) => row.state === 'fix' && !sentRows.has(row.row)) ?? []
        return current && rows.length > 0 ? { ...current, rows } : null
      })
    },
  })
  const busy = check.isPending || save.isPending
  const ready = list?.rows.filter((row) => row.state === 'ready') ?? []
  const fixCount = list?.rows.filter((row) => row.state === 'fix').length ?? 0
  // A row that a check moved to "fix" has its editor there instead.
  const editing = ready.some((row) => row.row === openRow) ? openRow : null
  const step = list ? 'review' : added > 0 ? 'done' : 'input'

  // Each step replaces the page; keyboard and screen-reader users follow it.
  useEffect(() => { heading.current?.focus() }, [step])

  const unsaved = list !== null && ready.length + fixCount > 0
  const blocker = useBlocker(() => unsaved && !leaving.current)
  useBeforeUnload((event) => { if (unsaved) event.preventDefault() })

  // Leaving was held back only while people were being added: let it go on.
  useEffect(() => { if (blocker.state === 'blocked' && !unsaved) blocker.proceed() }, [blocker, unsaved])

  function stay(): void {
    setDiscarding(null)
    if (blocker.state === 'blocked') blocker.reset()
  }
  function discard(): void {
    if (blocker.state !== 'blocked' && discarding === 'restart') {
      clear()
      return
    }
    leaving.current = true
    if (blocker.state === 'blocked') blocker.proceed()
    else onClose()
  }

  function change(rows: EmployeeBulkRow[]): void {
    if (!list) return
    save.reset()
    if (rows.length === 0) clear()
    // Keep what was typed on screen even when the check itself fails.
    else { latest.current = rows; setList({ ...list, rows }); check.mutate(rows) }
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[1240px] flex-1 px-4 pb-8 pt-4 md:px-8">
        <Button type="button" variant="ghost" className="-ms-3 min-h-11" disabled={save.isPending} onClick={() => unsaved ? setDiscarding('close') : onClose()}>
          <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />{t('employees.bulk.back')}
        </Button>
        <h1 ref={heading} tabIndex={-1} data-step-heading className="mb-1 mt-1 text-xl font-semibold">
          {t(step === 'done' ? 'employees.bulk.doneTitle' : 'employees.bulk.title', { count: added })}
        </h1>
        {step === 'input' && <p className="mb-5 max-w-[70ch] text-sm text-muted-foreground">{t('employees.bulk.intro')}</p>}

        {step === 'done' ? (
          <div className="mt-4 flex flex-wrap gap-3">
            <Link to="/employees?kind=employee_added" className={buttonVariants({ className: 'min-h-11' })}>{t('employees.bulk.viewAdded')}</Link>
            <Button type="button" variant="secondary" className="min-h-11" onClick={() => setAdded(0)}>{t('employees.bulk.another')}</Button>
          </div>
        ) : !list ? (
          <BulkListInput busy={read.isPending} error={errorText(read.error)} onRead={(source) => read.mutate(source)} />
        ) : (
          <>
            {added > 0 && <p role="status" className="mt-3 rounded-lg border border-success/30 bg-success-soft px-4 py-3 text-sm">{t('employees.bulk.added', { count: added })}</p>}
            <div className="mb-5 mt-1 space-y-1 text-sm text-muted-foreground">
              <p>{t('employees.bulk.reviewIntro')}</p>
              {!list.headings_found && <p className="text-warning">{t('employees.bulk.noHeadings')}</p>}
              {list.unused_headings.length > 0 && <p>{t('employees.bulk.unused')} {list.unused_headings.map((name, index) => <span key={`${index}-${name}`}>{index > 0 && t('employees.bulk.separator')}<bdi>{name}</bdi></span>)}</p>}
            </div>
            <BulkReview rows={list.rows} busy={busy} adding={save.isPending} editing={editing} onEdit={setOpenRow} onChange={change} />
          </>
        )}
      </div>

      {list && (
        <div className="sticky bottom-0 z-20 border-t border-border bg-surface">
          <div className="mx-auto flex w-full max-w-[1240px] flex-wrap items-center justify-end gap-2 px-4 py-3 md:px-8">
            <div className="me-auto min-w-0 text-sm">
              {errorText(check.error ?? save.error) && <p role="alert" className="text-destructive-text">{errorText(check.error ?? save.error)}</p>}
              <p role="status" className="text-muted-foreground">
                {busy ? t(save.isPending ? 'employees.bulk.adding' : 'employees.bulk.checking') : editing !== null ? t('employees.bulk.finishEdit') : fixCount > 0 ? t('employees.bulk.fixLeft', { count: fixCount }) : ''}
              </p>
            </div>
            <Button type="button" variant="secondary" className="min-h-11" disabled={busy} onClick={() => unsaved ? setDiscarding('restart') : clear()}>{t('employees.bulk.startOver')}</Button>
            <Button type="button" className="min-h-11" disabled={busy || ready.length === 0 || editing !== null || check.isError} onClick={() => save.mutate(ready)}>
              {t('employees.bulk.add', { count: ready.length })}
            </Button>
          </div>
        </div>
      )}

      <AlertDialog open={discarding !== null || blocker.state === 'blocked'} onOpenChange={(open) => { if (!open && !leaving.current) stay() }}>
        <AlertDialogContent role="alertdialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t(save.isPending ? 'employees.bulk.adding' : 'employees.bulk.discardTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t(save.isPending ? 'employees.bulk.waitBody' : 'employees.bulk.discardBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="min-h-11" onClick={stay}>{t('employees.bulk.keep')}</AlertDialogCancel>
            {!save.isPending && <AlertDialogAction className="min-h-11 bg-destructive text-destructive-foreground hover:bg-destructive hover:underline" onClick={discard}>{t('employees.bulk.discard')}</AlertDialogAction>}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
