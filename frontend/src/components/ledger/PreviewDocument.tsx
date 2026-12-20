import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState } from 'react'
import { ArrowLeft, File, FileArchive, Table2, WrapText } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { base64ToBytes } from '@/lib/pdf'
import { formatBytes } from '@/lib/fileTypes'

import { PasswordPrompt, PreviewNotice, PreviewPending, previewBarClass, previewToolClass } from './PreviewControls'
import { MAX_PREVIEW_BYTES, MAX_TEXT_BYTES, PreviewError, previewExtension, previewKind, readPreviewText, type PreviewFailure, type TextEncoding } from './previewFormats'
import { inspectPreviewImage, type ImageInfo } from './previewImage'
import { checkPreviewAccess, convertPreview, previewFailure, type ArchiveListing, type ArchiveMember, type ConversionOptions, type PreviewFile } from './previewTransport'

const PdfPreview = lazy(() => import('./PdfPreview'))
const ImagePreview = lazy(() => import('./ImagePreview'))
const SheetPreview = lazy(() => import('./SheetPreview'))

type Content =
  | { kind: 'pdf'; blob: Blob; slides?: boolean }
  | { kind: 'image'; blob: Blob; info: ImageInfo }
  | { kind: 'text'; blob: Blob; selectableEncoding: boolean }
  | { kind: 'sheet'; blob: Blob; extension: string }
  | ArchiveListing

type ConvertMember = (options: ConversionOptions, signal: AbortSignal) => Promise<Response>

async function renditionBlob(response: Response): Promise<Blob> {
  if (response.headers.get('X-Preview-Kind') !== 'pdf' || !response.headers.get('Content-Type')?.startsWith('text/plain')) return response.blob()
  return new Blob([base64ToBytes(await response.text())], { type: 'application/pdf' })
}

async function loadContent(file: PreviewFile, mode: 'preview' | 'print', password: string | undefined, signal: AbortSignal, memberConverter?: ConvertMember): Promise<Content> {
  const kind = previewKind(file.name)
  if (!kind) throw new PreviewError('unsupported')
  if (file.size > MAX_PREVIEW_BYTES) throw new PreviewError('limit')

  if (mode === 'print' || kind === 'office' || kind === 'slides' || kind === 'converted-image' || kind === 'structured' || kind === 'archive') {
    const options = { mode: mode === 'print' ? 'print' as const : undefined, password }
    const expectsPdf = mode === 'print' || kind === 'office' || kind === 'slides'
    const convert = memberConverter ?? ((params, abort) => convertPreview(file, params, abort))
    let response = await convert(options, signal)
    if (expectsPdf && response.status === 204) response = await convert({ ...options, encoding: 'base64' }, signal)
    if (kind === 'archive') {
      const listing = await response.json() as ArchiveListing
      if (listing.kind !== 'archive' || !Array.isArray(listing.entries)) throw new PreviewError('invalid')
      return listing
    }
    const blob = await renditionBlob(response)
    if (!blob.size) throw new PreviewError('invalid')
    if (expectsPdf) return { kind: 'pdf', blob, slides: kind === 'slides' }
    if (kind === 'converted-image') return { kind: 'image', blob, info: await inspectPreviewImage(blob, 'png') }
    return { kind: 'text', blob, selectableEncoding: false }
  }

  let blob = await file.load(signal)
  if (!blob.size && kind === 'pdf' && (file.previewPath || memberConverter)) {
    const options = { encoding: 'base64' as const }
    const response = await (memberConverter ? memberConverter(options, signal) : convertPreview(file, options, signal))
    blob = await renditionBlob(response)
  }
  if (!blob.size && kind !== 'text' && kind !== 'csv') throw new PreviewError('invalid')
  if (blob.size > MAX_PREVIEW_BYTES) throw new PreviewError('limit')
  if (kind === 'pdf') return { kind, blob }
  const extension = previewExtension(file.name)
  if (kind === 'image') return { kind, blob, info: await inspectPreviewImage(blob, extension) }
  if (kind === 'text') return { kind, blob, selectableEncoding: true }
  return { kind: 'sheet', blob, extension }
}

export function PreviewDocument({ file, onReady, onAccessLost, memberConverter }: {
  file: PreviewFile
  onReady?: () => void
  onAccessLost: () => void
  memberConverter?: ConvertMember
}): React.JSX.Element {
  const { t } = useTranslation()
  const [print, setPrint] = useState(false)
  const printButton = useRef<HTMLElement | null>(null)
  return (
    <>
      <div className={print ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
        <PreviewStage file={file} onReady={onReady} onAccessLost={onAccessLost} memberConverter={memberConverter} onPrint={previewKind(file.name) === 'sheet' ? () => {
          printButton.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
          setPrint(true)
        } : undefined} />
      </div>
      {print && (
        <>
          <div className={previewBarClass}>
            <button type="button" autoFocus className={previewToolClass} onClick={() => {
              setPrint(false)
              requestAnimationFrame(() => printButton.current?.focus({ preventScroll: true }))
            }}><Table2 aria-hidden />{t('ledger.viewer.backToGrid')}</button>
            <span className="text-xs text-muted-foreground">{t('ledger.viewer.printLayout')}</span>
          </div>
          <PreviewStage file={file} mode="print" onAccessLost={onAccessLost} memberConverter={memberConverter} />
        </>
      )}
    </>
  )
}

function PreviewStage({ file, mode = 'preview', onReady, onPrint, onAccessLost, memberConverter }: {
  file: PreviewFile
  mode?: 'preview' | 'print'
  onReady?: () => void
  onPrint?: () => void
  onAccessLost: () => void
  memberConverter?: ConvertMember
}): React.JSX.Element {
  const password = useRef<string | undefined>(undefined)
  const [attempt, setAttempt] = useState(0)
  const [incorrect, setIncorrect] = useState(false)
  const [state, setState] = useState<{ content: Content; archivePassword?: string } | PreviewFailure | null>(null)
  const current = useEffectEvent(() => ({ file, memberConverter }))
  const deny = useEffectEvent(onAccessLost)
  const access = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    access.current = controller
    const { signal } = controller
    void (async () => {
      // Let a development StrictMode cleanup abort before it sends an upload.
      await Promise.resolve()
      if (signal.aborted) return
      const { file: source, memberConverter: convert } = current()
      try {
        const content = await loadContent(source, mode, password.current, signal, convert)
        if (signal.aborted) return
        // A long-running conversion must still be readable after it completes.
        await checkPreviewAccess(source, signal)
        if (signal.aborted) return
        const archivePassword = content.kind === 'archive' ? password.current : undefined
        password.current = undefined
        setState({ content, archivePassword })
      } catch (error) {
        if (signal.aborted) return
        const reason = previewFailure(error)
        if (reason === 'locked') setIncorrect(Boolean(password.current))
        password.current = undefined
        if (reason === 'access') deny()
        else setState(reason)
      }
    })()
    return () => controller.abort()
  }, [attempt, mode])

  function restart(value?: string): void {
    password.current = value
    setState(null)
    setAttempt((count) => count + 1)
  }

  if (state === null) return <PreviewPending />
  if (state === 'locked') return <PasswordPrompt invalid={incorrect} onUnlock={restart} />
  if (typeof state === 'string') return <PreviewNotice reason={state} onRetry={state === 'unavailable' || state === 'changed' ? restart : undefined} />

  const ready = () => {
    if (!access.current?.signal.aborted) onReady?.()
  }
  const { content, archivePassword } = state
  return (
    <Suspense fallback={<PreviewPending />}>
      {content.kind === 'pdf' && <PdfPreview blob={content.blob} slides={content.slides} onReady={ready} onFailure={setState} />}
      {content.kind === 'image' && <ImagePreview blob={content.blob} info={content.info} name={file.name} onReady={ready} onError={setState} />}
      {content.kind === 'text' && <TextPreview blob={content.blob} selectableEncoding={content.selectableEncoding} onReady={ready} />}
      {content.kind === 'sheet' && <SheetPreview blob={content.blob} extension={content.extension} onReady={ready} onPrint={onPrint} />}
      {content.kind === 'archive' && <ArchivePreview file={file} listing={content} password={archivePassword} onReady={ready} onAccessLost={onAccessLost} onRefresh={() => restart(archivePassword)} />}
    </Suspense>
  )
}

function TextPreview({ blob, selectableEncoding, onReady }: { blob: Blob; selectableEncoding: boolean; onReady: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const [wrapped, setWrapped] = useState(true)
  const [encoding, setEncoding] = useState<TextEncoding>('unicode')
  const [decoded, setDecoded] = useState<{ text: string } | { error: PreviewFailure } | null>(null)
  const ready = useEffectEvent(onReady)
  useEffect(() => {
    let live = true
    void (async () => {
      try {
        if (blob.size > MAX_TEXT_BYTES) throw new PreviewError('limit')
        const text = readPreviewText(new Uint8Array(await blob.arrayBuffer()), encoding)
        if (live) setDecoded({ text })
      } catch (error) {
        if (live) setDecoded({ error: previewFailure(error) })
      }
    })()
    return () => { live = false }
  }, [blob, encoding])
  useEffect(() => { if (decoded && 'text' in decoded) ready() }, [decoded])

  return (
    <>
      <div className={previewBarClass}>
        <button type="button" className={previewToolClass} aria-pressed={wrapped} onClick={() => setWrapped((value) => !value)}><WrapText aria-hidden />{t('ledger.viewer.wrap')}</button>
        {selectableEncoding && (
          <select className="ms-auto h-9 shrink-0 rounded-md border border-border bg-surface px-2 text-base sm:text-sm" aria-label={t('ledger.viewer.encoding')} value={encoding} onChange={(event) => {
            setDecoded(null)
            setEncoding(event.target.value === 'windows-1256' ? 'windows-1256' : 'unicode')
          }}>
            <option value="unicode">{t('ledger.viewer.unicode')}</option>
            <option value="windows-1256">{t('ledger.viewer.windows1256')}</option>
          </select>
        )}
      </div>
      {!decoded ? <PreviewPending /> : 'error' in decoded ? <PreviewNotice reason={decoded.error} /> : decoded.text ? (
        <pre
          tabIndex={0}
          role="region"
          aria-label={t('ledger.viewer.text')}
          className={`min-h-0 flex-1 overflow-auto overscroll-contain px-4 py-4 text-start text-sm leading-relaxed [unicode-bidi:plaintext] ${wrapped ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'whitespace-pre'}`}
          dir="auto"
        >{decoded.text}</pre>
      ) : <p className="m-auto p-4 text-sm text-muted-foreground">{t('ledger.viewer.emptyFile')}</p>}
    </>
  )
}

function ArchivePreview({ file, listing, password, onReady, onAccessLost, onRefresh }: {
  file: PreviewFile
  listing: ArchiveListing
  password?: string
  onReady: () => void
  onAccessLost: () => void
  onRefresh: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [member, setMember] = useState<ArchiveMember | null>(null)
  const [invalidated, setInvalidated] = useState(false)
  const opener = useRef<HTMLButtonElement | null>(null)
  const ready = useEffectEvent(onReady)
  useEffect(() => { ready() }, [])
  async function openMember(entry: ArchiveMember, signal: AbortSignal, options?: ConversionOptions): Promise<Response> {
    try {
      return await convertPreview(file, {
        member: entry.id,
        password,
        memberMode: options ? options.mode ?? 'preview' : undefined,
        memberPassword: options?.password,
        encoding: options?.encoding,
      }, signal)
    } catch (error) {
      if (!signal.aborted && previewFailure(error) === 'changed') setInvalidated(true)
      throw error
    }
  }

  const memberFile: PreviewFile | null = member && {
    id: member.id, name: member.name, size: member.size, canDownload: false,
    load: async (signal) => (await openMember(member, signal ?? new AbortController().signal)).blob(),
    checkAccess: (signal) => checkPreviewAccess(file, signal),
  }

  if (invalidated) return <PreviewNotice reason="changed" onRetry={onRefresh} />
  return (
    <>
      <div hidden={member !== null} className={member ? 'hidden' : 'min-h-0 flex-1 overflow-auto overscroll-contain'}>
        <div className="flex items-center gap-2 border-b border-hairline bg-surface px-3 py-2.5 text-sm font-medium">
          <FileArchive className="size-4 text-muted-foreground" aria-hidden />{t('ledger.viewer.archiveEntries', { count: listing.entries.length })}
        </div>
        {listing.truncated && <p className="border-b border-hairline bg-surface px-3 py-2 text-sm text-muted-foreground" role="status">{t('ledger.viewer.archiveTruncated')}</p>}
        {listing.entries.length === 0 ? <p className="px-3 py-5 text-sm text-muted-foreground">{t('ledger.viewer.archiveEmpty')}</p> : (
          <ul className="divide-y divide-hairline" aria-label={t('ledger.viewer.archive')}>
            {listing.entries.map((entry) => {
              const kind = previewKind(entry.name)
              const canPreview = entry.can_preview && Boolean(kind && kind !== 'archive')
              return (
                <li key={entry.id} className="flex min-h-11 items-center gap-3 bg-surface px-3 text-sm">
                  <File className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  {canPreview ? (
                    <button type="button" title={entry.name} dir="auto" className="min-h-11 min-w-0 flex-1 truncate rounded text-start font-medium hover:text-primary hover:underline" onClick={(event) => { opener.current = event.currentTarget; setMember(entry) }}>{entry.name}</button>
                  ) : (
                    <span className="min-w-0 flex-1 truncate" dir="auto" title={entry.name}>{entry.name}</span>
                  )}
                  {!canPreview && <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{t('ledger.viewer.memberUnavailable')}</span>}
                  <bdi dir="ltr" className="shrink-0 text-xs tabular-nums text-muted-foreground">{formatBytes(entry.size)}</bdi>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      {memberFile && member && (
        <>
          <div className={previewBarClass}>
            <button type="button" autoFocus className={previewToolClass} onClick={() => {
              setMember(null)
              requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }))
            }}><ArrowLeft aria-hidden className="rtl:rotate-180" />{t('ledger.viewer.backToArchive')}</button>
            <bdi className="truncate text-sm" title={memberFile.name}>{memberFile.name}</bdi>
          </div>
          <PreviewDocument key={memberFile.id} file={memberFile} onAccessLost={onAccessLost} memberConverter={(options, signal) => openMember(member, signal, options)} />
        </>
      )}
    </>
  )
}
