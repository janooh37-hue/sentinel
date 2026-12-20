import { useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, File, Loader2, Maximize2, Minimize2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { AppLockContext } from '@/lib/appLockContext'
import { AuthContext } from '@/lib/authContext'
import { formatBytes } from '@/lib/fileTypes'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { useIsMobile } from '@/lib/useIsMobile'
import { useVisualViewportInset } from '@/lib/useVisualViewportInset'
import { cn } from '@/lib/utils'

import { PreviewNotice, previewToolClass } from './PreviewControls'
import { PreviewDocument } from './PreviewDocument'
import { checkPreviewAccess, previewFailure, type PreviewFile } from './previewTransport'

export type { PreviewFile } from './previewTransport'

interface UnifiedPreviewProps {
  files: PreviewFile[]
  startIndex: number
  /** Stable for one external click, even if the parent refreshes its file list. */
  request?: object
  onClose: () => void
  inline?: boolean
}

interface Selection {
  id?: string | number
  index: number
  name: string | undefined
  size: number | undefined
  activation: number
  direction?: 'previous' | 'next' | 'external'
}

function selected(files: PreviewFile[], index: number, activation: number, direction?: Selection['direction']): Selection {
  const file = files[index]
  return { id: file?.id, index, name: file?.name, size: file?.size, activation, direction }
}

export function UnifiedPreview({ files, startIndex, request, onClose, inline = false }: UnifiedPreviewProps): React.JSX.Element | null {
  const context = useContext(AuthContext)
  const locked = useContext(AppLockContext)
  const mobile = useIsMobile()
  const userId = context?.user?.id
  const [openingUser] = useState(userId)
  const [selection, setSelection] = useState(() => ({
    request, startIndex, ...selected(files, startIndex, 0),
  }))
  // Reset before committing a frame of the previous file. Internal next/previous
  // navigation leaves the external request alone.
  if (selection.request !== request || selection.startIndex !== startIndex) {
    setSelection({ request, startIndex, ...selected(files, startIndex, selection.activation + 1, 'external') })
  }
  const [expanded, setExpanded] = useState(false)
  const index = selection.id === undefined ? selection.index : files.findIndex((file) => file.id === selection.id)
  const file = files[index]
  const current = file && file.name === selection.name && file.size === selection.size ? file : undefined
  const unavailable = locked || userId !== openingUser || context?.status === 'anon' || !current
  const close = useEffectEvent(onClose)
  useEffect(() => { if (unavailable) close() }, [unavailable])

  if (unavailable || !current) return null
  const modal = mobile || !inline || expanded
  return (
    <ViewerFrame modal={modal} mobile={mobile} onClose={onClose}>
      <OpenedFile
        key={selection.activation}
        file={current}
        index={index}
        count={files.length}
        direction={selection.direction}
        canExpand={inline && !mobile}
        expanded={expanded}
        onExpand={() => setExpanded((value) => !value)}
        onNavigate={(delta) => {
          const next = index + delta
          if (next >= 0 && next < files.length) {
            setSelection({ request, startIndex, ...selected(files, next, selection.activation + 1, delta < 0 ? 'previous' : 'next') })
          }
        }}
        onClose={onClose}
      />
    </ViewerFrame>
  )
}

function ViewerFrame({ modal, mobile, onClose, children }: {
  modal: boolean
  mobile: boolean
  onClose: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const frame = useRef<HTMLDialogElement>(null)
  const openedInline = useRef(false)
  const { viewportHeight, keyboardOffset, offsetTop } = useVisualViewportInset(modal && mobile)
  useLayoutEffect(() => {
    const node = frame.current
    if (!node) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const scroll: { element: HTMLElement; left: number; top: number }[] = []
    for (let element = opener?.parentElement; element; element = element.parentElement) {
      if (element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth) {
        scroll.push({ element, left: element.scrollLeft, top: element.scrollTop })
      }
    }
    return () => {
      if (node.open) node.close()
      if (opener?.isConnected) opener.focus({ preventScroll: true })
      for (const { element, left, top } of scroll) if (element.isConnected) element.scrollTo(left, top)
    }
  }, [])

  useLayoutEffect(() => {
    const node = frame.current
    if (!node) return
    // Keep the same DOM and adapter mounted when entering/exiting the top
    // layer. Reparenting to a portal would throw away the current sheet/page.
    if (node.open) node.close()
    if (modal) node.showModal()
    else {
      node.show()
      if (!openedInline.current) {
        openedInline.current = true
        node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }
    node.querySelector<HTMLElement>('[data-preview-close]')?.focus({ preventScroll: true })
  }, [modal])

  return (
    <dialog
      ref={frame}
      aria-label={t('ledger.viewer.title')}
      aria-modal={modal || undefined}
      style={keyboardOffset > 0 && viewportHeight ? { height: viewportHeight, top: offsetTop, bottom: 'auto' } : undefined}
      className={cn(
        'overflow-hidden bg-surface-raised text-foreground open:flex open:flex-col backdrop:bg-black/55',
        modal
          ? mobile
            ? 'fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none border-none pb-[var(--safe-bottom)] pt-[var(--safe-top)]'
            : 'fixed inset-0 m-auto h-[min(90dvh,62rem)] max-h-none w-[calc(100%_-_2rem)] max-w-[90rem] rounded-xl border border-hairline shadow-xl'
          : 'relative m-0 mt-3 h-[clamp(24rem,68dvh,52rem)] max-h-none w-full max-w-none rounded-lg border border-hairline',
      )}
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); onClose() }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
    >
      {children}
    </dialog>
  )
}

function OpenedFile({ file, index, count, direction, canExpand, expanded, onExpand, onClose, onNavigate }: {
  file: PreviewFile
  index: number
  count: number
  direction?: Selection['direction']
  canExpand: boolean
  expanded: boolean
  onExpand: () => void
  onClose: () => void
  onNavigate: (delta: number) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const title = useId()
  const header = useRef<HTMLElement>(null)
  const [denied, setDenied] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState(false)
  const [auditError, setAuditError] = useState(false)
  const receipt = useRef(false)
  const download = useRef<AbortController | null>(null)
  const lifetime = useRef<AbortController | null>(null)
  const check = useEffectEvent((signal: AbortSignal) => checkPreviewAccess(file, signal))
  const monitor = Boolean(file.checkAccess || file.previewPath)

  useLayoutEffect(() => {
    if (!direction && !denied) return
    if (direction === 'external' && !denied) header.current?.scrollIntoView({ block: 'nearest' })
    const action = denied || direction === 'external' ? 'close' : direction === 'next' && index === count - 1 ? 'previous'
      : direction === 'previous' && index === 0 ? 'next' : direction
    const selector = action === 'close' ? '[data-preview-close]' : `[data-file-nav="${action}"]`
    header.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true })
  }, [count, denied, direction, index])

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    const { signal } = controller
    let checking = false
    const verify = async () => {
      if (checking || signal.aborted || document.visibilityState === 'hidden') return
      checking = true
      try {
        await check(signal)
      } catch (error) {
        if (!signal.aborted && previewFailure(error) === 'access') setDenied(true)
      } finally {
        checking = false
      }
    }
    const timer = monitor && !denied ? window.setInterval(() => { void verify() }, 10_000) : undefined
    if (timer !== undefined) {
      window.addEventListener('focus', verify)
      document.addEventListener('visibilitychange', verify)
    }
    return () => {
      controller.abort()
      download.current?.abort()
      if (timer !== undefined) {
        window.clearInterval(timer)
        window.removeEventListener('focus', verify)
        document.removeEventListener('visibilitychange', verify)
      }
    }
  }, [monitor, denied])

  async function record(action: 'preview' | 'download', signal?: AbortSignal): Promise<void> {
    try {
      await file.onEvent?.(action)
    } catch (error) {
      if (!signal?.aborted) {
        if (previewFailure(error) === 'access') setDenied(true)
        else setAuditError(true)
      }
      throw error
    }
  }

  function previewReady(): void {
    if (receipt.current || !file.onEvent) return
    receipt.current = true
    void record('preview', lifetime.current?.signal).catch(() => undefined)
  }

  async function downloadOriginal(): Promise<void> {
    if (download.current || denied || file.canDownload === false) return
    const controller = new AbortController()
    download.current = controller
    const { signal } = controller
    setDownloading(true)
    setDownloadError(false)
    try {
      if (file.checkAccess) await file.checkAccess(signal)
      signal.throwIfAborted()
      const original = await file.load(signal, 'download')
      signal.throwIfAborted()
      // Record the explicit, successful original retrieval, not a view or
      // derived file. If reauthorization denies it, do not initiate a save.
      if (file.onEvent) await record('download', signal).catch((error: unknown) => {
        if (previewFailure(error) === 'access') throw error
      })
      signal.throwIfAborted()
      saveOrShareBlob(original, file.name)
    } catch (error) {
      if (!signal.aborted) {
        if (previewFailure(error) === 'access') setDenied(true)
        else setDownloadError(true)
      }
    } finally {
      download.current = null
      if (!signal.aborted) setDownloading(false)
    }
  }

  return (
    <>
      <header ref={header} className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-hairline bg-surface px-2 py-1.5 sm:gap-x-2 sm:px-3" aria-labelledby={title} onKeyDown={(event) => {
        if (!event.target || !(event.target instanceof HTMLButtonElement) || !event.target.dataset.fileNav || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
        const next = (event.key === 'ArrowRight') !== (i18n.dir() === 'rtl')
        event.preventDefault()
        onNavigate(next ? 1 : -1)
      }}>
        <File className="hidden size-4 shrink-0 text-muted-foreground sm:block" aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 id={title} className="truncate text-sm font-semibold" dir="auto" title={denied ? undefined : file.name}>{denied ? t('ledger.viewer.title') : file.name}</h2>
          {!denied && file.size > 0 && <bdi dir="ltr" className="block text-xs tabular-nums text-muted-foreground">{formatBytes(file.size)}</bdi>}
        </div>
        {count > 1 && !denied && (
          <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label={t('ledger.viewer.filePosition', { current: index + 1, total: count })}>
            <button type="button" data-file-nav="previous" className={previewToolClass} disabled={index === 0} onClick={() => onNavigate(-1)} aria-label={t('ledger.viewer.previousFile')} title={t('ledger.viewer.previousFile')}><ChevronLeft aria-hidden className="rtl:rotate-180" /></button>
            <bdi dir="ltr" className="text-xs tabular-nums text-muted-foreground">{index + 1}/{count}</bdi>
            <button type="button" data-file-nav="next" className={previewToolClass} disabled={index === count - 1} onClick={() => onNavigate(1)} aria-label={t('ledger.viewer.nextFile')} title={t('ledger.viewer.nextFile')}><ChevronRight aria-hidden className="rtl:rotate-180" /></button>
          </div>
        )}
        {!denied && file.canDownload !== false && <button type="button" className={previewToolClass} disabled={downloading} onClick={() => { void downloadOriginal() }} aria-label={t('ledger.viewer.downloadOriginal')} title={t('ledger.viewer.downloadOriginal')}>
          {downloading ? <Loader2 className="motion-safe:animate-spin" aria-hidden /> : <Download aria-hidden />}<span className="hidden lg:inline">{t('ledger.viewer.downloadOriginal')}</span>
        </button>}
        {canExpand && !denied && <button type="button" className={previewToolClass} onClick={onExpand} aria-label={t(expanded ? 'ledger.viewer.collapse' : 'ledger.viewer.expand')} title={t(expanded ? 'ledger.viewer.collapse' : 'ledger.viewer.expand')}>
          {expanded ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
        </button>}
        <button type="button" data-preview-close className={previewToolClass} onClick={onClose} aria-label={t('common.close')} title={t('common.close')}><X aria-hidden /></button>
      </header>
      {!denied && (downloadError || auditError) && <p className="border-b border-hairline bg-surface px-3 py-2 text-sm text-muted-foreground" role="status">{t(downloadError ? 'common.downloadFailed' : 'ledger.viewer.activityNotSaved')}</p>}
      {denied ? <PreviewNotice reason="access" /> : <PreviewDocument file={file} onReady={previewReady} onAccessLost={() => setDenied(true)} />}
    </>
  )
}
