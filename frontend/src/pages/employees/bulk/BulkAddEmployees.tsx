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
import type { BulkPlace } from './BulkPlacePanel'
import { isolate, mayBeSomeoneElse, type BulkDraft } from './bulkModel'

const LIST_ERRORS = new Set([
  'EMPLOYEE_LIST_TOO_LONG', 'EMPLOYEE_LIST_EMPTY', 'EMPLOYEE_LIST_UNREADABLE', 'EMPLOYEE_LIST_FILE_TOO_LARGE', 'EMPLOYEE_LIST_NOT_READY',
])

export function BulkAddEmployees({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [list, setList] = useState<EmployeeBulkRead | null>(null)
  const [added, setAdded] = useState(0)
  const [text, setText] = useState('')
  const [place, setPlace] = useState<BulkPlace>({})
  const [discarding, setDiscarding] = useState<'restart' | 'close' | null>(null)
  const leaving = useRef(false)
  const latest = useRef<readonly EmployeeBulkRow[]>([])
  const [openRow, setOpenRow] = useState<number | null>(null)
  // Typed on a row and not sent yet. Held here so that no other change to the list loses it.
  const [drafts, setDrafts] = useState<ReadonlyMap<number, BulkDraft>>(new Map())
  const [unchecked, setUnchecked] = useState<ReadonlySet<number>>(new Set())
  // They needed fixing, and are now found in Sentinel: perhaps by the very number to correct.
  const [held, setHeld] = useState<ReadonlySet<number>>(new Set())
  const unsettled = (row: EmployeeBulkRow): boolean => mayBeSomeoneElse(row) || (row.state === 'exists' && held.has(row.row))
  const heading = useRef<HTMLHeadingElement>(null)

  const errorText = (error: unknown): string | null => error == null ? null
    : error instanceof ApiError && LIST_ERRORS.has(error.code) ? t(`employees.bulk.error.${error.code}`) : apiErrorMessage(error)

  /** Drops the list with every trace of its last check, so the next one starts clean. */
  function clear(total = 0): void {
    latest.current = []
    check.reset()
    save.reset()
    setAdded(total)
    setDrafts(new Map())
    setUnchecked(new Set())
    setHeld(new Set())
    setPlace({})
    setOpenRow(null)
    setDiscarding(null)
    setList(null)
  }

  const read = useMutation({
    mutationFn: (source: string | File) => typeof source === 'string' ? api.readEmployeeList(source) : api.uploadEmployeeList(source),
    onSuccess: (data, source) => {
      clear()
      setList(data)
      if (typeof source === 'string') setText('')
    },
  })
  const check = useMutation({
    mutationFn: api.checkEmployeeList,
    // Boxes stay open during a check, so an older answer must not undo a newer change.
    onSuccess: ({ rows }, sent) => {
      if (sent !== latest.current) return
      const fixing = new Set(list?.rows.filter((row) => row.state === 'fix').map(({ row }) => row))
      setHeld((current) => new Set([...current, ...rows.filter((row) => row.state === 'exists' && fixing.has(row.row)).map(({ row }) => row)]))
      setList((current) => current && { ...current, rows })
      setUnchecked(new Set())
    },
  })
  const save = useMutation({
    mutationFn: api.addEmployeeList,
    // Also after an error: the people may have been saved before the answer was lost.
    onSettled: () => qc.invalidateQueries({ predicate: ({ queryKey }) => queryKey.some((part) => typeof part === 'string' && /employee|dashboard|timesheet|expiry/.test(part)) }),
    onSuccess: (result, sent) => {
      setAdded((total) => total + result.added.length)
      if (result.added.length > 0) toast.success(t('employees.bulk.added', { count: result.added.length }))
      const known = result.skipped.filter((row) => !mayBeSomeoneElse(row)).length
      if (known > 0) toast.info(t('employees.bulk.skipped', { count: known }))
      // Someone else took the number meanwhile: this person was not added and stays.
      const taken = new Map(result.skipped.filter(mayBeSomeoneElse).map((row) => [row.row, row]))
      const sentRows = new Set(sent.map(({ row }) => row))
      const rows = list?.rows.flatMap((row) => taken.get(row.row) ?? ((row.state === 'fix' || unsettled(row)) && !sentRows.has(row.row) ? [row] : [])) ?? []
      setList((current) => current && rows.length > 0 ? { ...current, rows } : null)
      // Their problems may have been about someone who is now in Sentinel.
      latest.current = rows
      if (rows.length > 0) check.mutate(rows)
    },
  })
  const busy = check.isPending || save.isPending
  const ready = list?.rows.filter((row) => row.state === 'ready') ?? []
  const fixCount = list?.rows.filter((row) => row.state === 'fix').length ?? 0
  // A row that a check moved to "fix" has its editor there instead. One that became ready
  // with something still typed opens here, so that it is saved or cancelled before adding.
  const editing = (ready.find((row) => row.row === openRow) ?? ready.find((row) => drafts.has(row.row)))?.row ?? null
  // No answer, or one from a server that stopped midway: the people may be saved or not.
  const unknownResult = save.isError && !(save.error instanceof ApiError && save.error.status < 500)
  const step = list ? 'review' : added > 0 ? 'done' : 'input'

  // Each step replaces the page; keyboard and screen-reader users follow it.
  useEffect(() => { heading.current?.focus() }, [step])

  const placeWaiting = Object.values(place).some((value) => value.trim())
  const unsaved = list ? ready.length + fixCount > 0 || list.rows.some(unsettled) : step === 'input' && text.trim() !== ''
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

  function draft(row: number, typed: BulkDraft): void {
    setDrafts((current) => {
      const next = new Map(current)
      if (Object.keys(typed).length > 0) next.set(row, typed)
      else next.delete(row)
      return next
    })
  }
  function change(rows: EmployeeBulkRow[], sent: readonly number[] = []): void {
    if (!list) return
    save.reset()
    if (rows.length === 0) {
      clear(added)
      return
    }
    // Keep what was typed on screen even when the check itself fails.
    const before = new Set(list.rows)
    const left = new Set(rows.map(({ row }) => row))
    latest.current = rows
    setList({ ...list, rows })
    setDrafts((current) => new Map([...current].filter(([row]) => left.has(row) && !sent.includes(row))))
    setUnchecked((current) => new Set([...current, ...rows.filter((row) => !before.has(row)).map(({ row }) => row)]))
    check.mutate(rows)
  }
  const notReady = save.error instanceof ApiError && save.error.code === 'EMPLOYEE_LIST_NOT_READY'
  const failure = unknownResult ? t('employees.bulk.unknownResult') : errorText(check.error ?? save.error)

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
          <BulkListInput text={text} onText={setText} busy={read.isPending} error={errorText(read.error)} onRead={(source) => read.mutate(source)} />
        ) : (
          <>
            {added > 0 && <p role="status" className="mt-3 rounded-lg border border-success/30 bg-success-soft px-4 py-3 text-sm">{t('employees.bulk.added', { count: added })}</p>}
            <div className="mb-5 mt-1 space-y-1 text-sm text-muted-foreground">
              <p>{t('employees.bulk.reviewIntro')}</p>
              {!list.headings_found && <p className="text-warning">{t('employees.bulk.noHeadings')}</p>}
              {list.other_sheets.length > 0 && <p className="text-warning">{t('employees.bulk.otherSheets', { sheet: isolate(list.sheet ?? '') })} {list.other_sheets.map((name, index) => <span key={name}>{index > 0 && t('employees.bulk.separator')}<bdi>{name}</bdi></span>)}</p>}
              {list.unused_headings.length > 0 && <p>{t('employees.bulk.unused')} {list.unused_headings.map((name, index) => <span key={`${index}-${name}`}>{index > 0 && t('employees.bulk.separator')}<bdi>{name}</bdi></span>)}</p>}
            </div>
            <BulkReview rows={list.rows} unsettled={unsettled} unchecked={unchecked} drafts={drafts} place={place} onPlace={setPlace} adding={save.isPending} editing={editing} opened={openRow} onEdit={setOpenRow} onDraft={draft} onChange={change} />
          </>
        )}
      </div>

      {list && (
        <div className="sticky bottom-0 z-20 border-t border-border bg-surface">
          <div className="mx-auto flex w-full max-w-[1240px] flex-wrap items-center justify-end gap-2 px-4 py-3 md:px-8">
            <div className="me-auto min-w-0 text-sm">
              {failure && <p role="alert" className="text-destructive-text">{failure}</p>}
              <p role="status" className="text-muted-foreground">
                {busy ? t(save.isPending ? 'employees.bulk.adding' : 'employees.bulk.checking') : editing !== null ? t('employees.bulk.finishEdit') : placeWaiting ? t('employees.bulk.finishPlace') : fixCount > 0 ? t('employees.bulk.fixLeft', { count: fixCount }) : ''}
              </p>
            </div>
            <Button type="button" variant="secondary" className="min-h-11" disabled={save.isPending} onClick={() => unsaved ? setDiscarding('restart') : clear()}>{t('employees.bulk.startOver')}</Button>
            {(check.isError || notReady || unknownResult) && <Button type="button" variant="secondary" className="min-h-11" onClick={() => change(list.rows)}>{t('employees.bulk.checkAgain')}</Button>}
            <Button type="button" className="min-h-11" disabled={busy || ready.length === 0 || editing !== null || placeWaiting || check.isError || unknownResult} onClick={() => save.mutate(ready)}>
              {t('employees.bulk.add', { count: ready.length })}
            </Button>
          </div>
        </div>
      )}

      <AlertDialog open={discarding !== null || blocker.state === 'blocked'} onOpenChange={(open) => { if (!open && !leaving.current) stay() }}>
        <AlertDialogContent role="alertdialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t(save.isPending ? 'employees.bulk.adding' : 'employees.bulk.discardTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t(save.isPending ? 'employees.bulk.waitBody' : unknownResult ? 'employees.bulk.unknownResult' : 'employees.bulk.discardBody')}</AlertDialogDescription>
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
