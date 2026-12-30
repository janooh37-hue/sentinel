import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { FolderOpen, FolderUp, X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { api } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { normalizeDigits } from '@/lib/utils'
import { kinds, matchFiles, renewalIssue, type Folders, type Kind, type RenewalRow } from './renewalFiles'

function FolderPicker({ kind, files, onChange }: { kind: Kind; files: File[]; onChange: (files: File[]) => void }) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const label = t(`expiry.bulk.${kind}`)
  const action = t(files.length ? 'expiry.bulk.change' : 'expiry.bulk.choose')
  return (
    <div className="flex flex-wrap items-center gap-2 py-3">
      <div className="min-w-0 flex-1 basis-32">
        <div className="font-semibold">{label}</div>
        {files.length > 0 && <div className="text-muted-foreground">
          <bdi className="block [overflow-wrap:anywhere]">{files[0]?.webkitRelativePath?.split('/')[0]}</bdi>
          {t('expiry.bulk.files', { total: files.length })}
        </div>}
      </div>
      <input type="file" multiple hidden aria-label={label} ref={input} {...{ webkitdirectory: '' }}
        onChange={event => {
          const selected = Array.from(event.target.files ?? [])
          if (selected.length) onChange(selected)
          event.target.value = ''
        }} />
      <Button variant="secondary" onClick={() => input.current?.click()} aria-label={`${action} · ${label}`}>
        <FolderOpen className="size-4" aria-hidden />
        {action}
      </Button>
      {files.length > 0 && <Button variant="ghost" size="icon" aria-label={`${t('common.remove')} · ${label}`} onClick={() => onChange([])}>
        <X className="size-4" aria-hidden />
      </Button>}
    </div>
  )
}

function preview(file: File) {
  const type = /\.pdf$/i.test(file.name) ? 'application/pdf' : /\.png$/i.test(file.name) ? 'image/png' : 'image/jpeg'
  const url = URL.createObjectURL(file.slice(0, file.size, type))
  window.open(url, '_blank', 'noopener,noreferrer')
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

type Review = NonNullable<RenewalRow['review']>
type ScanMode = 'pending' | 'retry'
type Progress = { done: number; total: number } & (
  | { action: 'checking'; index: number; mode: ScanMode }
  | { action: 'saving' }
)

function dateHint(review: Review) {
  if (!review.date) return 'enterDate'
  if (review.date.length !== 10 || review.date <= review.today) return 'future'
}

function numberHint(review: Review) {
  if (review.passportNo === null) return
  const number = review.passportNo.trim()
  if (!number) return 'enterNumber'
  if (!/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(number)) return 'numberRequired'
}

function isPending(row: RenewalRow) {
  return !!row.item && !row.issue && !row.scanIssue && !row.review
}

function canRetryScan(row: RenewalRow) {
  return row.scanIssue === 'scanBusy' || row.scanIssue === 'scanFailed' ||
    row.scanIssue === 'incomplete' || row.saveIssue === 'changed'
}

function isSelected(row: RenewalRow): row is RenewalRow & Required<Pick<RenewalRow, 'item' | 'review'>> {
  const { item, review, issue, saved } = row
  return !!item && !issue && row.saveIssue !== 'changed' && row.saveIssue !== 'stale' && !saved &&
    !!review?.included && !dateHint(review) && !numberHint(review)
}

function RenewalDialog() {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const [folders, setFolders] = useState<Folders>({ passport: [], uae_id: [] })
  const [rows, setRows] = useState<RenewalRow[]>([])
  const [limit, setLimit] = useState(25)
  const [progress, setProgress] = useState<Progress>()
  const [finished, setFinished] = useState(false)
  const [stopped, setStopped] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => {
    const operation = controller.current
    controller.current = null
    operation?.abort()
  }, [])
  const expired = useQuery({ queryKey: ['expiry', 0, 'all'], queryFn: () => api.getExpiry(0, 'all') })
  const same = folders.passport.length > 0 && folders.passport.length === folders.uae_id.length &&
    folders.passport.every((file, i) => {
      const other = folders.uae_id[i]
      return other && file.webkitRelativePath === other.webkitRelativePath && file.name === other.name &&
        file.size === other.size && file.lastModified === other.lastModified
    })
  let selected = 0
  let saved = 0
  let hidden = 0
  let reviewed = 0
  let matched = 0
  let pending = 0
  let retryable = 0
  let hasPassport = false
  rows.forEach((row, index) => {
    if (row.item && !row.issue) {
      matched++
      if (row.kind === 'passport') hasPassport = true
      if (isPending(row)) pending++
      if (canRetryScan(row)) retryable++
      if (row.review) reviewed++
    }
    if (row.saved) saved++
    if (isSelected(row)) {
      selected++
      if (index >= limit) hidden++
    }
  })
  const summary = t('expiry.bulk.summary', { saved, remaining: rows.length - saved })
  const scanning = progress?.action === 'checking'
  const saving = progress?.action === 'saving'
  const progressText = progress && t(`expiry.bulk.${progress.action}`, { done: progress.done, total: progress.total })

  function changeRow(index: number, update: (row: RenewalRow) => RenewalRow) {
    setRows(current => current.map((row, i) => i === index ? update(row) : row))
  }

  function finishOperation(operation: AbortController) {
    if (controller.current !== operation) return
    controller.current = null
    setProgress(undefined)
  }

  async function reviewFiles(mode: ScanMode = 'pending') {
    if (controller.current) return
    let batch = rows
    let total = mode === 'retry' ? retryable : matched
    let done = mode === 'retry' ? 0 : matched - pending
    if (!batch.length) {
      if (!expired.data || same) return
      batch = matchFiles(folders, expired.data)
      total = batch.reduce((count, row) => count + Number(isPending(row)), 0)
      setRows(batch)
    }

    setStopped(false)
    const operation = new AbortController()
    controller.current = operation
    const eligible = mode === 'retry' ? canRetryScan : isPending
    // Keep one upload in flight, including while an interrupted request settles.
    for (const [index, row] of batch.entries()) {
      if (operation.signal.aborted) break
      if (!row.item || !eligible(row)) continue
      setProgress({ action: 'checking', index, mode, done, total })
      let result: Pick<RenewalRow, 'review' | 'scanIssue'>
      try {
        const { digest, today, expiry, passport_no } = await api.reviewRenewal(row.item, row.file, operation.signal)
        const review = {
          digest, today, date: expiry ?? '', passportNo: row.kind === 'passport' ? passport_no ?? '' : null,
          included: false,
        }
        review.included = mode !== 'retry' && !dateHint(review) && !numberHint(review)
        result = { review, scanIssue: undefined }
      } catch (error) {
        result = { review: undefined, scanIssue: renewalIssue(error, 'scanFailed') }
      }
      if (operation.signal.aborted) break
      changeRow(index, current => ({ ...current, saveIssue: undefined, ...result }))
      done++
    }
    finishOperation(operation)
  }

  async function saveSelected() {
    if (controller.current || !selected) return
    setStopped(false)
    const operation = new AbortController()
    controller.current = operation
    let done = 0
    for (const [index, row] of rows.entries()) {
      if (operation.signal.aborted) break
      if (!isSelected(row)) continue
      setProgress({ action: 'saving', done, total: selected })
      let saveIssue: RenewalRow['saveIssue']
      try {
        const { date, digest, passportNo } = row.review
        await api.renewDocument(row.item, row.file, date, digest, passportNo?.trim().toUpperCase() ?? null)
      } catch (error) {
        saveIssue = renewalIssue(error, 'saveFailed')
      }
      if (controller.current !== operation) break
      // Stop skips later saves, but this request may have committed. Keep its outcome and never auto-retry.
      changeRow(index, current => saveIssue
        ? { ...current, review: { ...row.review, included: false }, saveIssue }
        : { ...current, saved: true, saveIssue: undefined })
      done++
    }
    if (controller.current === operation) setFinished(true)
    finishOperation(operation)
    for (const key of ['expiry', 'employees', 'employee-detail', 'vault']) {
      void qc.invalidateQueries({ queryKey: [key] })
    }
  }

  function edit(index: number, patch: Partial<Pick<Review, 'date' | 'passportNo' | 'included'>>) {
    changeRow(index, row => {
      if (!row.review) return row
      const review = { ...row.review, ...patch }
      if (dateHint(review) || numberHint(review)) review.included = false
      return { ...row, review }
    })
  }

  return (
    <DialogContent className={hasPassport ? 'max-w-4xl text-sm' : 'max-w-2xl text-sm'} hideClose={!!progress}
      onPointerDownOutside={event => event.preventDefault()}
      onEscapeKeyDown={event => { if (progress) event.preventDefault() }}>
      <div className="min-h-0 overflow-y-auto">
        <span role="status" className="sr-only">
          {stopped && `${t(progress ? 'expiry.bulk.stopping' : 'expiry.bulk.stopped')} `}
          {progressText ?? (finished ? summary : rows.length ? t('expiry.bulk.ready', { total: reviewed }) : '')}
        </span>
        <DialogHeader className="pe-14">
          <DialogTitle>{t('expiry.bulk.title')}</DialogTitle>
          <DialogDescription>
            {stopped && !progress && <span className="block">{t('expiry.bulk.stopped')}</span>}
            {finished && <span className="block tabular-nums">{summary}</span>}
            {(!finished || saved < rows.length) && t(rows.length ? 'expiry.bulk.check' : 'expiry.bulk.instructions')}
          </DialogDescription>
        </DialogHeader>
        {rows.length === 0 ? <div className="px-4 pb-4">
          <div className="divide-y divide-hairline">
            {kinds.map(kind => <FolderPicker key={kind} kind={kind} files={folders[kind]}
              onChange={files => setFolders({ ...folders, [kind]: files })} />)}
          </div>
          <p className="mt-2 text-muted-foreground">{t('expiry.bulk.scope')}</p>
          {same && <p role="alert" className="mt-2 text-destructive-text">{t('expiry.bulk.same')}</p>}
          {expired.isError && <p role="alert">{t('common.loadError')} <Button variant="link" onClick={() => void expired.refetch()}>{t('common.retry')}</Button></p>}
        </div> : <ul className="divide-y divide-hairline px-4">
          {rows.slice(0, limit).map((row, index) => {
            const { file, kind, issue, item, review, saved, scanIssue, saveIssue } = row
            const locked = saving || saveIssue === 'changed' || saveIssue === 'stale'
            const label = `${t(`expiry.docType.${kind}`)} · ${item?.employee_id ?? ''}`
            const dateMessage = review && dateHint(review)
            const numberMessage = review && numberHint(review)
            const incomplete = !!(dateMessage || numberMessage)
            const queued = scanning && !stopped && index >= progress.index &&
              (progress.mode === 'retry' ? canRetryScan(row) : isPending(row))
            const problem = issue ?? (queued ? undefined : scanIssue) ?? saveIssue
            const scanStatus = queued ? (progress.index === index ? 'reading' : 'queued')
              : isPending(row) ? 'notScanned'
                : incomplete && !saved && !problem ? 'detailsRequired' : undefined
            return <li key={index} className="flex flex-wrap items-start gap-x-3 gap-y-2 py-3">
              <div className="min-w-0 flex-1 basis-52 [overflow-wrap:anywhere]">
                {item && <div className="font-semibold"><bdi>{pickEmployeeName(item, i18n.language)}</bdi> <bdi dir="ltr">{item.employee_id}</bdi></div>}
                <div>{t(`expiry.docType.${kind}`)} {item && <bdi dir="ltr" className="ms-1 tabular-nums">{item.expiry_date}</bdi>}</div>
                <bdi dir="ltr" className="text-xs text-muted-foreground">{file.webkitRelativePath || file.name}</bdi>
                {item && !issue && <div className="flex flex-wrap items-center gap-x-3">
                  <Button variant="link" size="sm" className="px-0" onClick={() => preview(file)}>
                    {t('common.preview')}
                  </Button>
                  {scanStatus && <span className="text-xs text-muted-foreground">{t(`expiry.bulk.${scanStatus}`)}</span>}
                </div>}
                {problem && <p className="text-destructive-text">{t(`expiry.bulk.${problem}`)}</p>}
              </div>
              {saved && <span className="font-semibold">{t('expiry.bulk.saved')} <bdi dir="ltr">{review?.date}</bdi></span>}
              {review && !issue && !saved && <div className="flex w-full min-w-0 flex-wrap items-start gap-2 sm:w-auto sm:flex-nowrap">
                <label className="flex min-h-11 basis-full items-center gap-2 sm:basis-auto">
                  <input type="checkbox" className="size-4 accent-primary" aria-label={`${t('expiry.bulk.select')} · ${label}`}
                    disabled={locked || incomplete} checked={!incomplete && review.included}
                    onChange={event => edit(index, { included: event.target.checked })} />
                  {t('expiry.bulk.select')}
                </label>
                {review.passportNo !== null && <label className="grid min-w-0 grow basis-36 content-start gap-1 text-xs text-muted-foreground sm:w-44 sm:flex-none">
                  {t('expiry.bulk.passportNumber')}
                  <Input dir="ltr" readOnly={locked} autoComplete="off" spellCheck={false} maxLength={64} className="min-w-0 font-mono"
                    aria-label={`${t('expiry.bulk.passportNumber')} · ${label}`} aria-invalid={numberMessage === 'numberRequired'}
                    aria-describedby={numberMessage && `renewal-number-${index}`}
                    value={review.passportNo} onChange={event => edit(index, { passportNo: normalizeDigits(event.target.value) })} />
                  {numberMessage && <span id={`renewal-number-${index}`} className={numberMessage === 'numberRequired' ? 'text-destructive-text' : undefined}>
                    {t(`expiry.bulk.${numberMessage}`)}
                  </span>}
                </label>}
                <label className="grid min-w-0 grow basis-36 content-start gap-1 text-xs text-muted-foreground sm:w-40 sm:flex-none">
                  {t('expiry.bulk.newDate')}
                  <Input type="date" readOnly={locked} dir="ltr" className="min-w-0" aria-label={`${t('expiry.bulk.newDate')} · ${label}`}
                    aria-invalid={dateMessage === 'future'} aria-describedby={dateMessage && `renewal-date-${index}`}
                    value={review.date} onChange={event => edit(index, { date: event.target.value })} />
                  {dateMessage && <span id={`renewal-date-${index}`} className={dateMessage === 'future' ? 'text-destructive-text' : undefined}>
                    {t(`expiry.bulk.${dateMessage}`)}
                  </span>}
                </label>
              </div>}
            </li>
          })}
          {limit < rows.length && <li><Button variant="link" onClick={() => setLimit(limit + 25)}>{t('expiry.bulk.more')}</Button></li>}
        </ul>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-hairline px-4 py-3">
        {progress ? <>
          <div className="grid min-w-0 flex-1 basis-32 gap-1">
            <span>{stopped ? t('expiry.bulk.stopping') : progressText}</span>
            <progress aria-label={progressText} className="h-2 w-full accent-primary" max={progress.total} value={progress.done} />
          </div>
          <Button variant="secondary" disabled={stopped} onClick={() => { setStopped(true); controller.current?.abort() }}>
            {t('expiry.bulk.stop')}
          </Button>
        </> : rows.length === 0 ? <Button onClick={() => void reviewFiles()}
            disabled={same || !expired.isSuccess || !(folders.passport.length || folders.uae_id.length)}>{t('expiry.bulk.review')}</Button>
          : <>
            {hidden > 0 && <span className="basis-full text-end text-xs">{t('expiry.bulk.hidden', { total: hidden })}</span>}
            <Button variant="secondary" onClick={() => { setRows([]); setLimit(25); setFinished(false); setStopped(false) }}>{t('expiry.bulk.back')}</Button>
            {pending > 0 && <Button variant="secondary" onClick={() => void reviewFiles()}>
              {t('expiry.bulk.resume', { total: pending })}
            </Button>}
            {retryable > 0 && <Button variant="secondary" onClick={() => void reviewFiles('retry')}>
              {t('expiry.bulk.retryScans', { total: retryable })}
            </Button>}
            {(!finished || selected > 0) && <Button disabled={!selected} onClick={() => void saveSelected()}>
              {t('expiry.bulk.confirm', { total: selected })}
            </Button>}
          </>}
      </div>
    </DialogContent>
  )
}

export function BulkRenewal({
  trigger = true,
  open: controlledOpen,
  onOpenChange,
}: {
  trigger?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
} = {}) {
  const { t } = useTranslation()
  const [localOpen, setLocalOpen] = useState(false)
  const open = controlledOpen ?? localOpen
  function setOpen(next: boolean): void {
    if (controlledOpen === undefined) setLocalOpen(next)
    onOpenChange?.(next)
  }
  return <DialogRoot open={open} onOpenChange={setOpen}>
    {trigger && <DialogTrigger asChild><Button><FolderUp className="size-4" aria-hidden />{t('expiry.bulk.title')}</Button></DialogTrigger>}
    {open && <RenewalDialog />}
  </DialogRoot>
}
