import { ArrowLeft, Ban, FileCheck2, FileWarning, Printer, Search, Undo2, Upload } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { api, type ArmoryPaperFilters, type ArmoryPaperRead } from '@/lib/api'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { toast } from '@/lib/toast'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { useIsMobile } from '@/lib/useIsMobile'
import { useFormPapers } from '@/lib/useStationery'
import { cn } from '@/lib/utils'

import { Ltr } from '../ArmoryLtr'
import { ArmoryReadFailure } from '../ArmoryReadFailure'
import { actorName, displayDate, licenceStatusKey, orgDateIso, safeLabel, useArmoryLocale } from '../armoryFormat'
import { armoryErrorMessage, isArmoryAccessError, useArmoryAccess, useArmoryPaper, useArmoryPapers, useUploadArmoryPaperFile } from '../armoryQueries'
import { patchArmoryParams, readArmoryId } from '../armoryUrl'
import { CancelPaperDialog } from './CancelPaperDialog'
import { PaperSheet } from './PaperSheet'
import { ReceiveBackDialog } from './ReceiveBackDialog'

const KINDS = ['all', 'handing', 'return', 'receipt'] as const
const STATES = ['all', 'out', 'unsigned'] as const satisfies readonly ArmoryPaperFilters['state'][]
const FILE_TYPES = '.pdf,.png,.jpg,.jpeg,.webp'
const panel = 'min-w-0 rounded-xl border border-border bg-surface'

export function PapersPane({ safeId, onWork }: { safeId: number | null; onWork(): void }): React.JSX.Element {
  const { t } = useArmoryLocale()
  const mobile = useIsMobile()
  const [params, setParams] = useSearchParams()
  const [kind, setKind] = useState<(typeof KINDS)[number]>('all')
  const [state, setState] = useState<(typeof STATES)[number]>('all')
  const [search, setSearch] = useState(() => params.get('q') ?? '')
  const q = useDebouncedValue(search.trim(), 250)
  const scope = JSON.stringify([safeId, kind, state, q])
  const [paging, setPaging] = useState({ scope, page: 1 })
  const page = paging.scope === scope ? paging.page : 1
  const papers = useArmoryPapers({
    ...(safeId === null ? {} : { safe_id: safeId }), ...(kind === 'all' ? {} : { kind }), ...(q ? { q } : {}), state, page,
  })
  const results = papers.data
  const lastPage = results ? Math.max(1, Math.ceil(results.total / results.page_size)) : 1
  // Cancelling or uploading can empty the last filtered page.
  if (results && page > lastPage) setPaging({ scope, page: lastPage })

  const chosenId = readArmoryId(params, 'paper')
  // Beside the list one paper is always open. It stays open when a refresh puts a newer one on top.
  const listed = `${scope}:${page}`
  const firstId = results?.items[0]?.id ?? null
  const [auto, setAuto] = useState<{ listed: string; id: number | null }>({ listed, id: null })
  if (firstId !== null && (auto.listed !== listed || auto.id === null)) setAuto({ listed, id: firstId })
  const paperId = chosenId ?? (mobile || auto.listed !== listed ? null : auto.id)
  const paper = useArmoryPaper(paperId)
  const record = paper.data
  const { data: formPapers } = useFormPapers()
  // A saved preview link must not print a paper cancelled since.
  const printing = params.get('print') === '1' && chosenId !== null && record?.state !== 'cancelled' && record?.kind !== 'serials'
  const list = useRef<HTMLUListElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const printRef = useRef<HTMLButtonElement>(null)
  const previous = useRef({ chosenId, printing })
  const kept = useRef<number | null>(null)
  const headingId = useId()

  useEffect(() => {
    const last = previous.current
    previous.current = { chosenId, printing }
    if (chosenId !== null && chosenId === kept.current) kept.current = null
    else if (last.printing && !printing) printRef.current?.focus()
    else if (chosenId !== null && (chosenId !== last.chosenId || printing !== last.printing)) heading.current?.focus()
    else if (chosenId === null && last.chosenId !== null) list.current?.querySelector<HTMLElement>(`[data-paper="${last.chosenId}"]`)?.focus()
  }, [chosenId, printing])

  function open(id: number | null, print = false, replace = id === null) {
    setParams(current => patchArmoryParams(current, { paper: id, print: print ? 1 : null }), { replace })
  }

  /** Work started on the open paper keeps it open, also when the list disappears on a narrow screen. */
  function keep() {
    onWork()
    if (chosenId !== null || paperId === null) return
    kept.current = paperId
    setParams(current => patchArmoryParams(current, { paper: paperId }), { replace: true })
  }

  const detail = record ? null : paper.isError
    ? <ArmoryReadFailure query={paper} className="p-4" />
    : <p role="status" className="p-4 text-sm text-muted-foreground">{t('assets.armory.loadingText')}</p>

  if (printing) {
    return <section aria-labelledby={headingId} className="space-y-4">
      <div data-print-hide className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="secondary" className="min-h-11" onClick={() => open(chosenId, false, true)}><ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t('assets.armory.backToPaper')}</Button>
          <h2 id={headingId} ref={heading} tabIndex={-1} className="font-semibold outline-none">{t('assets.armory.printPreview')}</h2>
        </div>
        {record && formPapers && <Button type="button" className="min-h-11" onClick={() => window.print()}><Printer className="size-4" aria-hidden />{t('assets.armory.print')}</Button>}
      </div>
      {record ? <div dir="ltr" className="armory-paper-scroll"><PaperSheet paper={record} /></div> : detail}
    </section>
  }

  return <div className={cn('grid min-w-0 items-start gap-4', paperId !== null && 'md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]')}>
    <section hidden={mobile && chosenId !== null} aria-label={t('assets.armory.papers')} className={panel}>
      <div className="grid gap-3 border-b border-hairline p-3 sm:p-4">
        <div role="group" aria-label={t('assets.armory.paperKind')} className="grid grid-cols-2 gap-1 rounded-lg border border-hairline bg-surface-raised p-1 lg:grid-cols-4">
          {KINDS.map(value => <Button key={value} type="button" variant="ghost" aria-pressed={value === kind} onClick={() => setKind(value)}
            className="min-h-11 min-w-0 whitespace-normal px-1 aria-pressed:bg-primary-soft aria-pressed:text-primary-text">{t(`assets.armory.paperKinds.${value}`)}</Button>)}
        </div>
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
          <div className="relative min-w-0">
            <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input type="search" autoComplete="off" maxLength={120} className="min-h-11 ps-9" aria-label={t('assets.armory.searchPapers')} placeholder={t('assets.armory.searchPapers')}
              value={search} onChange={event => setSearch(event.target.value)} />
          </div>
          <select aria-label={t('assets.armory.status')} className={cn(NATIVE_SELECT, 'min-h-11')} value={state} onChange={event => setState(STATES.find(value => value === event.target.value) ?? 'all')}>
            {STATES.map(value => <option key={value} value={value}>{t(`assets.armory.paperFilters.${value}`)}</option>)}
          </select>
        </div>
      </div>
      <ArmoryReadFailure query={papers} className="p-4" />
      {!results ? !papers.isError && <p role="status" className="p-4 text-sm text-muted-foreground">{t('assets.armory.loadingText')}</p>
          : results.items.length === 0 ? <p className="p-4 text-sm text-muted-foreground">{t('assets.armory.noPapers')}</p>
            : <ul ref={list} className="divide-y divide-hairline">
              {results.items.map(row => <li key={row.id}><PaperRow paper={row} selected={paperId === row.id} onSelect={() => open(row.id)} /></li>)}
            </ul>}
      {results && lastPage > 1 && <nav aria-label={t('assets.armory.pages')} className="flex items-center justify-between gap-2 border-t border-hairline p-3">
        <Button type="button" variant="secondary" className="min-h-11" disabled={page <= 1} onClick={() => setPaging({ scope, page: page - 1 })}>{t('common.previous')}</Button>
        <Ltr className="text-sm tabular-nums text-muted-foreground">{page}/{lastPage}</Ltr>
        <Button type="button" variant="secondary" className="min-h-11" disabled={page >= lastPage} onClick={() => setPaging({ scope, page: page + 1 })}>{t('common.next')}</Button>
      </nav>}
    </section>
    {paperId !== null && <section aria-labelledby={headingId} className={cn(panel, 'md:sticky md:top-4')}>
      <header className="space-y-1 border-b border-hairline p-4">
        {mobile && <Button type="button" variant="secondary" className="mb-2 min-h-11" onClick={() => open(null)}><ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t('assets.armory.back')}</Button>}
        <h2 id={headingId} ref={heading} tabIndex={-1} className="text-lg font-semibold outline-none wrap-anywhere">
          {record ? <PaperTitle paper={record} /> : t('assets.armory.papers')}
        </h2>
        {record && <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"><Ltr>{record.record_ref}</Ltr><PaperBadge paper={record} /></p>}
      </header>
      {record && <ArmoryReadFailure query={paper} className="px-4 pt-4" />}
      {record ? <PaperDetail key={record.id} paper={record} printRef={printRef} onPrint={() => open(record.id, true)} onOpen={open} onStart={keep} /> : detail}
    </section>}
  </div>
}

function PaperTitle({ paper }: { paper: ArmoryPaperRead }) {
  const { t, name } = useArmoryLocale()
  return <>{t(`assets.armory.paperKinds.${paper.kind}`)}: <bdi>{paper.person ? name(paper.person) : paper.held_at ? safeLabel(paper.held_at) : paper.source ? t(`assets.armory.source.${paper.source}`) : safeLabel(paper.safe)}</bdi></>
}

function PaperBadge({ paper }: { paper: ArmoryPaperRead }) {
  const { t } = useArmoryLocale()
  if (paper.kind !== 'handing' && paper.state !== 'cancelled') return null
  return <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', paper.state === 'out' ? 'bg-warning-soft text-foreground'
    : paper.state === 'cancelled' ? 'bg-accent-soft text-destructive-text' : 'bg-success-soft text-foreground')}>{t(`assets.armory.paperState.${paper.state}`)}</span>
}

function PaperRow({ paper, selected, onSelect }: { paper: ArmoryPaperRead; selected: boolean; onSelect(): void }) {
  const { t } = useArmoryLocale()
  const units = paper.lines.reduce((total, line) => total + line.qty, 0)
  const lost = paper.lines.reduce((total, line) => total + (line.not_returned_qty ?? 0), 0)
  return <button type="button" data-paper={paper.id} aria-current={selected ? 'true' : undefined} onClick={onSelect}
    className="block min-h-11 w-full space-y-1 px-4 py-3 text-start wrap-anywhere hover:bg-surface-tinted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=true]:bg-primary-soft">
    <span className="flex flex-wrap items-baseline justify-between gap-2"><span className="font-semibold"><PaperTitle paper={paper} /></span><PaperBadge paper={paper} /></span>
    <span className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted-foreground">
      <Ltr>{displayDate(paper.paper_date)}</Ltr><Ltr>{paper.record_ref}</Ltr><bdi>{safeLabel(paper.safe)}</bdi>
      <span>{t('assets.armory.unitCount', { count: units })}</span>
      {lost > 0 && <span>{t('assets.armory.notReturnedN', { count: lost })}</span>}
    </span>
    {paper.state !== 'cancelled' && paper.kind !== 'serials' && <span className={cn('flex items-center gap-1 text-xs', paper.file ? 'text-muted-foreground' : 'text-warning')}>
      {paper.file ? <FileCheck2 aria-hidden className="size-3.5" /> : <FileWarning aria-hidden className="size-3.5" />}
      {t(paper.file ? 'assets.armory.signed' : 'assets.armory.unsigned')}
    </span>}
  </button>
}

type Open = (paperId: number) => void

function PaperDetail({ paper, printRef, onPrint, onOpen, onStart }: { paper: ArmoryPaperRead; printRef: React.RefObject<HTMLButtonElement | null>; onPrint(): void; onOpen: Open; onStart(): void }) {
  const { t, isAr } = useArmoryLocale()
  const { canEdit } = useArmoryAccess()
  const [task, setTask] = useState<'return' | 'cancel' | null>(null)
  const returnRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const { person } = paper
  const live = paper.state !== 'cancelled'
  const handing = paper.kind === 'handing'
  const signable = paper.kind !== 'serials'
  // A form closed by lost access does not come back by itself.
  if (task !== null && !canEdit) setTask(null)
  function start(next: 'return' | 'cancel') {
    onStart()
    setTask(next)
  }
  return <div className="space-y-4 p-4">
    {signable && (live || paper.file) && <SignedPaper paper={paper} editable={canEdit && live} onStart={onStart} />}
    <div className="flex flex-wrap gap-2">
      {live && signable && <Button ref={printRef} type="button" variant="secondary" className="min-h-11" onClick={onPrint}><Printer className="size-4" aria-hidden />{t(handing ? 'assets.armory.printHanding' : 'assets.armory.printReceiving')}</Button>}
      {canEdit && paper.state === 'out' && <Button ref={returnRef} type="button" className="min-h-11" onClick={() => start('return')}><Undo2 className="size-4 rtl:-scale-x-100" aria-hidden />{t('assets.armory.receiveBack')}</Button>}
      {canEdit && live && <Button ref={cancelRef} type="button" variant="ghost" className="min-h-11 text-destructive-text" onClick={() => start('cancel')}><Ban className="size-4" aria-hidden />{t('assets.armory.cancelPaper')}</Button>}
    </div>
    <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
      <Fact label={t('assets.armory.date')}><Ltr>{displayDate(paper.paper_date)}</Ltr></Fact>
      <Fact label={t('assets.armory.safe')}><bdi>{safeLabel(paper.safe)}</bdi></Fact>
      {paper.held_at && <Fact label={t('assets.armory.heldAt')}><bdi>{safeLabel(paper.held_at)}</bdi></Fact>}
      {person && <Fact label={t('assets.armory.employeeId')}><Ltr>{person.employee_id}</Ltr>{person.is_former && <span className="block text-warning">{t('assets.armory.employeeStatus.former')}</span>}</Fact>}
      {paper.licence_status && <Fact label={t('assets.armory.licenceState')}>{t(licenceStatusKey(paper.licence_status))}</Fact>}
      {paper.licence_status && <Fact label={t('assets.armory.courseRound')}>{paper.course_round === null ? t('assets.armory.noCourse') : <Ltr>{paper.course_round}</Ltr>}</Fact>}
      {paper.reference && <Fact label={t('assets.armory.reference')}><bdi>{paper.reference}</bdi></Fact>}
      <Fact label={t('assets.armory.recordedBy')}><bdi>{actorName(paper.recorded_by, isAr ? 'ar' : 'en') ?? t('assets.armory.none')}</bdi></Fact>
      {paper.note && <Fact label={t('assets.armory.note')} wide><bdi>{paper.note}</bdi></Fact>}
      {paper.cancelled_at && <Fact label={t('assets.armory.paperState.cancelled')} wide>
        <Ltr>{displayDate(orgDateIso(paper.cancelled_at))}</Ltr> · <bdi>{actorName(paper.cancelled_by, isAr ? 'ar' : 'en')}</bdi> · <bdi>{paper.cancel_reason}</bdi>
      </Fact>}
    </dl>
    {paper.handing_id !== null && <Button type="button" variant="link" className="min-h-11 px-0 text-primary-text" onClick={() => onOpen(paper.handing_id as number)}>{t('assets.armory.openHanding')}</Button>}
    <table className="w-full border-y border-hairline text-sm">
      <caption className="sr-only">{t('assets.armory.items')}</caption>
      <thead className="border-b border-hairline text-xs text-muted-foreground"><tr>
        <th scope="col" className="py-2 text-start font-medium">{t('assets.armory.item')}</th>
        <th scope="col" className="py-2 ps-2 text-end font-medium">{t('assets.armory.quantity')}</th>
        {handing && live && <th scope="col" className="py-2 ps-2 text-end font-medium">{t('assets.armory.stillOut')}</th>}
      </tr></thead>
      <tbody className="divide-y divide-hairline">
        {paper.lines.map(line => <tr key={line.id} className="align-top">
          <th scope="row" className="py-2 text-start font-medium wrap-anywhere"><bdi>{line.item.name}</bdi>
            {line.serial_code && <span className="block text-xs font-normal text-muted-foreground"><Ltr className="font-mono">{line.serial_code}</Ltr></span>}
            {line.batch && <span className="block text-xs font-normal text-muted-foreground"><Ltr className="font-mono">{line.batch.batch_ref}</Ltr> · <Ltr>{displayDate(line.batch.expires_on)}</Ltr></span>}
            {!!line.not_returned_qty && <span className="block text-xs font-normal text-warning">{t('assets.armory.notReturnedN', { count: line.not_returned_qty })}</span>}
          </th>
          <td className="py-2 ps-2 text-end"><Ltr className="tabular-nums">{line.qty}</Ltr></td>
          {handing && live && <td className="py-2 ps-2 text-end"><Ltr className="tabular-nums">{line.remaining_qty}</Ltr></td>}
        </tr>)}
      </tbody>
    </table>
    {canEdit && task === 'return' && <ReceiveBackDialog paper={paper} returnFocusRef={returnRef} onClose={() => setTask(null)} onSaved={saved => { setTask(null); onOpen(saved.id) }} />}
    {canEdit && task === 'cancel' && <CancelPaperDialog paper={paper} returnFocusRef={cancelRef} onClose={() => setTask(null)} onSaved={() => setTask(null)} />}
  </div>
}

function Fact({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return <div className={cn('min-w-0 wrap-anywhere', wide && 'col-span-full')}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="mt-0.5">{children}</dd></div>
}

/** The scan of the signed paper: the proof the app itself never collects. */
function SignedPaper({ paper, editable, onStart }: { paper: ArmoryPaperRead; editable: boolean; onStart(): void }) {
  const { t } = useArmoryLocale()
  const input = useRef<HTMLInputElement>(null)
  const client = useQueryClient()
  const upload = useUploadArmoryPaperFile()
  /** The scan on screen when the keeper chose to replace it, not one that arrives while the picker is open. */
  const seen = useRef<string | null>(null)
  const onScreen = useRef(false)
  useEffect(() => {
    onScreen.current = true
    return () => { onScreen.current = false }
  }, [])
  const [viewError, setViewError] = useState<unknown>(null)
  const [opening, setOpening] = useState(false)
  const { file } = paper
  const error = upload.error ?? viewError
  if (!file && !editable) return <p className="text-sm text-warning">{t('assets.armory.unsigned')}</p>

  async function send(chosen: File) {
    try {
      await upload.mutateAsync({ paperId: paper.id, file: chosen, seen: seen.current })
    } catch (failure) {
      // The message below is gone once the keeper opens another paper.
      if (!onScreen.current) toast.error(t('assets.armory.errors.scanNotUploaded', { ref: paper.record_ref, error: armoryErrorMessage(failure) }))
    }
  }

  async function view(name: string) {
    setViewError(null)
    setOpening(true)
    try {
      saveOrShareBlob(await api.getArmoryPaperFile(paper.id), name, { openInTab: true })
    } catch (failure) {
      setViewError(failure)
      // Like a denied write: controls the keeper no longer has disappear.
      if (isArmoryAccessError(failure)) void client.invalidateQueries({ queryKey: ['my-capabilities'] })
    } finally {
      setOpening(false)
    }
  }

  return <div className={cn('space-y-2 rounded-lg p-3', file ? 'bg-success-soft' : 'bg-warning-soft')}>
    <p className="flex items-start gap-2 text-sm font-medium">
      {file ? <FileCheck2 aria-hidden className="mt-0.5 size-4 shrink-0" /> : <FileWarning aria-hidden className="mt-0.5 size-4 shrink-0" />}
      <span className="min-w-0 wrap-anywhere">{t(file ? 'assets.armory.signed' : 'assets.armory.unsignedHint')}
        {file && <span className="block text-xs font-normal"><bdi>{file.name}</bdi> · <Ltr>{displayDate(orgDateIso(file.uploaded_at))}</Ltr></span>}</span>
    </p>
    <div className="flex flex-wrap gap-2">
      {file && <Button type="button" variant="secondary" className="min-h-11" disabled={opening} onClick={() => void view(file.name)}>{t('assets.armory.viewSigned')}</Button>}
      {editable && <>
        <input ref={input} type="file" hidden accept={FILE_TYPES} aria-label={t('assets.armory.uploadSigned')} onChange={event => {
          const chosen = event.target.files?.[0]
          event.target.value = ''
          if (chosen) void send(chosen)
        }} />
        <Button type="button" variant={file ? 'ghost' : 'default'} className="min-h-11" disabled={upload.isPending} onClick={() => { onStart(); seen.current = file?.uploaded_at ?? null; input.current?.click() }}>
          <Upload aria-hidden className="size-4" />{t(upload.isPending ? 'common.saving' : file ? 'assets.armory.replaceSigned' : 'assets.armory.uploadSigned')}
        </Button>
      </>}
    </div>
    {error !== null && <p role="alert" className="text-sm text-destructive-text">{armoryErrorMessage(error)}</p>}
  </div>
}
