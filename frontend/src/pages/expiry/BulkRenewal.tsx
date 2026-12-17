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

function needsNumber(review: Review) {
  return review.passportNo !== null && !/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(review.passportNo.trim())
}

function ready(review: Review) {
  return review.date.length === 10 && review.date > review.today && !needsNumber(review)
}

function isSelected(row: RenewalRow): row is RenewalRow & Required<Pick<RenewalRow, 'item' | 'review'>> {
  const { item, review, issue, saved } = row
  return !!item && !issue && row.saveIssue !== 'changed' && !saved && !!review?.included && ready(review)
}

function RenewalDialog({ close }: { close: () => void }) {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const [folders, setFolders] = useState<Folders>({ passport: [], uae_id: [] })
  const [rows, setRows] = useState<RenewalRow[]>([])
  const [limit, setLimit] = useState(25)
  const [progress, setProgress] = useState<{ action: 'checking' | 'saving'; done: number; total: number }>()
  const [finished, setFinished] = useState(false)
  const [stopped, setStopped] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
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
  rows.forEach((row, index) => {
    if (row.review) reviewed++
    if (row.saved) saved++
    if (isSelected(row)) {
      selected++
      if (index >= limit) hidden++
    }
  })
  const summary = t('expiry.bulk.summary', { saved, remaining: rows.length - saved })
  const progressText = progress && t(`expiry.bulk.${progress.action}`, { done: progress.done, total: progress.total })

  async function reviewFiles() {
    if (!expired.data) return
    setStopped(false)
    const batch = matchFiles(folders, expired.data)
    const matches = batch.filter(row => !row.issue)
    const operation = new AbortController()
    controller.current = operation
    // One file at a time: the OCR engine has a shared gate, and files may be 25 MiB each.
    for (const [done, row] of matches.entries()) {
      if (operation.signal.aborted || !row.item) break
      setProgress({ action: 'checking', done, total: matches.length })
      try {
        const { digest, today, expiry, passport_no } = await api.reviewRenewal(row.item, row.file, operation.signal)
        const passportNo = row.kind === 'passport' ? passport_no ?? '' : null
        const review = { digest, today, date: expiry ?? '', passportNo, included: false }
        row.review = { ...review, included: ready(review) }
      } catch (error) {
        row.issue = renewalIssue(error, 'scanFailed')
      }
    }
    if (!operation.signal.aborted) setRows(batch)
    setStopped(operation.signal.aborted)
    setProgress(undefined)
  }

  async function saveSelected() {
    setStopped(false)
    const operation = new AbortController()
    controller.current = operation
    const results = rows.slice()
    let done = 0
    for (const [index, row] of rows.entries()) {
      if (operation.signal.aborted) break
      if (!isSelected(row)) continue
      setProgress({ action: 'saving', done, total: selected })
      try {
        const { date, digest, passportNo } = row.review
        await api.renewDocument(row.item, row.file, date, digest, passportNo?.trim().toUpperCase() ?? null)
        results[index] = { ...row, saved: true, saveIssue: undefined }
      } catch (error) {
        // The server may have committed before the response was lost. Never auto-retry.
        results[index] = {
          ...row,
          review: { ...row.review, included: false },
          saveIssue: renewalIssue(error, 'saveFailed'),
        }
      }
      done++
    }
    setRows(results)
    setStopped(operation.signal.aborted)
    setFinished(true)
    setProgress(undefined)
    for (const key of ['expiry', 'employees', 'employee-detail', 'vault']) {
      void qc.invalidateQueries({ queryKey: [key] })
    }
  }

  function edit(index: number, patch: Partial<Review>) {
    setRows(current => current.map((row, i) => {
      if (i !== index || !row.review) return row
      const review = { ...row.review, ...patch }
      const newlyReady = !row.saveIssue && !ready(row.review)
      review.included = ready(review) && (patch.included ?? (newlyReady || row.review.included))
      return { ...row, review }
    }))
  }

  return (
    <DialogContent className={rows.some(row => row.review && row.kind === 'passport') ? 'max-w-4xl text-sm' : 'max-w-2xl text-sm'} hideClose={!!progress}
      onPointerDownOutside={event => event.preventDefault()}
      onEscapeKeyDown={event => { if (progress) event.preventDefault() }}>
      <div className="min-h-0 overflow-y-auto">
        <span role="status" className="sr-only">
          {progressText ?? (finished ? summary : rows.length ? t('expiry.bulk.ready', { total: reviewed }) : '')}
          {stopped && t('expiry.bulk.stopped')}
        </span>
        <DialogHeader className="pe-14">
          <DialogTitle>{t('expiry.bulk.title')}</DialogTitle>
          <DialogDescription>
            {stopped && `${t('expiry.bulk.stopped')} `}
            {finished ? summary
              : t(rows.length ? 'expiry.bulk.check' : 'expiry.bulk.instructions')}
          </DialogDescription>
        </DialogHeader>
        {progress ? <div className="grid gap-3 p-5">
          {progressText}
          <progress aria-label={progressText} className="w-full accent-primary" max={progress.total} value={progress.done} />
        </div> : rows.length === 0 ? <div className="px-4 pb-4">
          <div className="divide-y divide-hairline">
            {kinds.map(kind => <FolderPicker key={kind} kind={kind} files={folders[kind]}
              onChange={files => setFolders({ ...folders, [kind]: files })} />)}
          </div>
          <p className="mt-2 text-muted-foreground">{t('expiry.bulk.scope')}</p>
          {same && <p role="alert" className="mt-2 text-destructive-text">{t('expiry.bulk.same')}</p>}
          {expired.isError && <p role="alert">{t('common.loadError')} <Button variant="link" onClick={() => void expired.refetch()}>{t('common.retry')}</Button></p>}
        </div> : <ul className="divide-y divide-hairline px-4">
          {rows.slice(0, limit).map(({ file, kind, issue, item, review, saved, saveIssue }, index) => {
            const stale = saveIssue === 'changed'
            const label = `${t(`expiry.docType.${kind}`)} · ${item?.employee_id ?? ''}`
            const invalid = review && (review.date <= review.today || review.date.length !== 10)
            const invalidNumber = review && needsNumber(review)
            return <li key={index} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3">
              <div className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">
                {item && <div className="font-semibold"><bdi>{pickEmployeeName(item, i18n.language)}</bdi> <bdi dir="ltr">{item.employee_id}</bdi></div>}
                <div>{t(`expiry.docType.${kind}`)} {item && <bdi dir="ltr" className="ms-1 tabular-nums">{item.expiry_date}</bdi>}</div>
                <bdi dir="ltr" className="text-xs text-muted-foreground">{file.webkitRelativePath || file.name}</bdi>
                {review && <Button variant="link" size="sm" onClick={() => preview(file)}>{t('common.preview')}</Button>}
                {(issue || saveIssue) && <p className="text-destructive-text">{t(`expiry.bulk.${issue ?? saveIssue}`)}</p>}
              </div>
              {saved && <span className="font-semibold">{t('expiry.bulk.saved')} <bdi dir="ltr">{review?.date}</bdi></span>}
              {review && !issue && !saved && <div className="flex flex-wrap items-center gap-2">
                <label className="flex min-h-11 items-center gap-2">
                  <input type="checkbox" className="size-4 accent-primary" aria-label={`${t('expiry.bulk.select')} · ${label}`}
                    disabled={stale || !ready(review)} checked={review.included} onChange={event => edit(index, { included: event.target.checked })} />
                  {t('expiry.bulk.select')}
                </label>
                {review.passportNo !== null && <label className="grid w-44 max-w-full gap-1 text-xs text-muted-foreground">
                  {t('expiry.bulk.passportNumber')}
                  <Input dir="ltr" readOnly={stale} autoComplete="off" spellCheck={false} maxLength={64} className="min-w-0 font-mono"
                    aria-label={`${t('expiry.bulk.passportNumber')} · ${label}`} aria-invalid={invalidNumber}
                    aria-describedby={invalidNumber ? `renewal-number-${index}` : undefined}
                    value={review.passportNo} onChange={event => edit(index, { passportNo: normalizeDigits(event.target.value) })} />
                  {invalidNumber && <span id={`renewal-number-${index}`} className="text-destructive-text">{t('expiry.bulk.numberRequired')}</span>}
                </label>}
                <label className="grid gap-1 text-xs text-muted-foreground">
                  {t('expiry.bulk.newDate')}
                  <Input type="date" readOnly={stale} dir="ltr" className="min-w-0 max-w-48" aria-label={`${t('expiry.bulk.newDate')} · ${label}`}
                    aria-invalid={invalid} aria-describedby={invalid ? `renewal-date-${index}` : undefined}
                    value={review.date} onChange={event => edit(index, { date: event.target.value })} />
                  {invalid && <span id={`renewal-date-${index}`} className="text-destructive-text">{t('expiry.bulk.future')}</span>}
                </label>
              </div>}
            </li>
          })}
          {limit < rows.length && <li><Button variant="link" onClick={() => setLimit(limit + 25)}>{t('expiry.bulk.more')}</Button></li>}
        </ul>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-hairline px-4 py-3">
        {progress ? <Button variant="secondary" onClick={() => controller.current?.abort()}>{t('expiry.bulk.stop')}</Button>
          : rows.length === 0 ? <Button onClick={() => void reviewFiles()}
              disabled={same || !expired.isSuccess || !(folders.passport.length || folders.uae_id.length)}>{t('expiry.bulk.review')}</Button>
          : <>
            {hidden > 0 && <span className="basis-full text-end text-xs">{t('expiry.bulk.hidden', { total: hidden })}</span>}
            <Button variant="secondary" onClick={() => { setRows([]); setLimit(25); setFinished(false); setStopped(false) }}>{t('expiry.bulk.back')}</Button>
            {finished && <Button variant="secondary" onClick={close}>{t('common.close')}</Button>}
            {(!finished || selected > 0) && <Button disabled={!selected} onClick={() => void saveSelected()}>
              {t('expiry.bulk.confirm', { total: selected })}
            </Button>}
          </>}
      </div>
    </DialogContent>
  )
}

export function BulkRenewal() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return <DialogRoot open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button><FolderUp className="size-4" aria-hidden />{t('expiry.bulk.title')}</Button></DialogTrigger>
    {open && <RenewalDialog close={() => setOpen(false)} />}
  </DialogRoot>
}
