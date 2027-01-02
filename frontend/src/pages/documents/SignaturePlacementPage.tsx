/**
 * SignaturePlacementPage — the in-app signature placement workspace
 * (approval-signature-placement plan §9). Reached only via
 * `AdjustSignatureAction`; never launches Word merely to load (the editor
 * query always passes `measure: true` here because the workspace is, by
 * definition, actually open — plan §7.4).
 *
 * Two mutually exclusive modes, matching what `describe_editor` can ever
 * report for one document:
 *  - Placement (`can_adjust && signatures.length > 0`): drag/nudge the one
 *    tracked signature, Reset to its originally measured position, Save.
 *  - Legacy identification (`can_identify`, admin-only, no tracked artifact
 *    yet): confirm which unmarked image in the verified source DOCX is the
 *    manager/approver signature. Candidates carry no page/x/y — identifying
 *    a legacy signature never runs Word measurement (plan §7.2 "changes no
 *    rendered pixel") — so candidates are offered as a thumbnail list
 *    alongside the ordinary multi-page document PDF for visual
 *    cross-reference, not as an exact on-canvas overlay.
 *
 * Physical PDF coordinates never mirror in RTL — only surrounding chrome
 * does (plan §9.9). The canvas column is pinned `direction: ltr` exactly
 * like `BookRecordPage`'s desk.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from '@/lib/toast'
import { AlertCircle, ArrowLeft, Loader2, History as HistoryIcon, Check } from 'lucide-react'

import {
  api,
  ApiError,
  apiErrorMessage,
  type LegacyCandidateRead,
  type SignatureEditorRead,
  type SignatureHistoryItemRead,
  type SignatureRead,
} from '@/lib/api'
import { NotFoundPage } from '@/pages/NotFoundPage'
import { PageError } from '@/pages/PageError'
import { nothingToShow } from '@/lib/keptRead'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { useIdentity } from '@/lib/useIdentity'
import { EmployeePicker } from '@/pages/application/EmployeePicker'
import DocPdfCanvas, { type PageBox } from '@/pages/application/DocPdfCanvas'
import {
  cornerDragWidthPt,
  dragToPosition,
  MIN_SIGNATURE_WIDTH_MM,
  mmToPt,
  pageAtPoint,
  placeSignature,
  ptToMm,
  resizeToWidth,
} from '@/components/signature/signature-utils'

interface Draft {
  page: number
  x: number
  y: number
  /** Physical width (pt); the height always follows the signature's aspect ratio. */
  widthPt: number
}

/** Height / width of the selected signature — locked for every resize. */
function signatureAspect(selected: SignatureRead): number {
  return selected.width_pt && selected.height_pt ? selected.height_pt / selected.width_pt : 0
}

/** Where the server has the signature, as the start of an edit. */
function placementOf(signature: SignatureRead | null): Draft | null {
  return signature && signature.page != null && signature.x != null && signature.y != null &&
    signature.width_pt != null && signature.height_pt != null
    ? { page: signature.page, x: signature.x, y: signature.y, widthPt: signature.width_pt }
    : null
}

function samePlacement(a: Draft | null, b: Draft | null): boolean {
  return a === b || (!!a && !!b && a.page === b.page && a.x === b.x && a.y === b.y && a.widthPt === b.widthPt)
}

function widthChanged(draft: Draft, selected: SignatureRead): boolean {
  return Math.abs(draft.widthPt - (selected.width_pt ?? 0)) > 1e-6
}

const editorQueryOptions = (documentId: number) => ({
  queryKey: ['signature-editor', documentId, 'measured'],
  queryFn: () => api.getSignatureEditor(documentId, true),
  enabled: Number.isFinite(documentId),
})

/** Holds only the read, so that losing access also drops the unsaved draft below it. */
export function SignaturePlacementPage(): React.JSX.Element {
  const { documentId: rawId } = useParams<{ documentId: string }>()
  const documentId = Number(rawId)
  const editorQuery = useQuery(editorQueryOptions(documentId))
  if (!Number.isFinite(documentId)) return <NotFoundPage />
  if (nothingToShow(editorQuery)) return <PageError error={editorQuery.error} retry={editorQuery.refetch} />
  return <PlacementEditor key={documentId} documentId={documentId} />
}

function PlacementEditor({ documentId }: { documentId: number }): React.JSX.Element {
  const navigate = useNavigate()
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const qc = useQueryClient()

  const { isAdmin } = useIdentity()
  const editorQuery = useQuery(editorQueryOptions(documentId))
  const historyQuery = useQuery({
    queryKey: ['signature-history', documentId],
    queryFn: () => api.getSignatureHistory(documentId),
  })

  const description = editorQuery.data
  const signatures = description?.signatures ?? []
  const placementMode = !!description?.can_adjust && signatures.length > 0
  const identifyMode = !!description?.can_identify && !placementMode

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = signatures.find((s) => s.id === selectedId) ?? signatures[0] ?? null

  // Re-baseline the local draft whenever the selection changes or the
  // server snapshot moves forward (a fresh Save) — computed during render
  // (React's documented "adjusting state when a prop changes" pattern),
  // never carrying a stale draft across either. Not a `useEffect`: setting
  // state directly in the render body while a derived key changes is the
  // sanctioned way to avoid an extra commit-then-effect render cascade.
  // An edit that is not saved stays when only the document moved on, and says so (`kept`):
  // saving it replaces what someone else did meanwhile.
  const draftKey = selected ? `${selected.id}:${description?.signature_revision ?? 0}` : null
  const [draft, setDraft] = useState<Draft | null>(null)
  const [loaded, setLoaded] = useState<{ key: string | null; id?: string; draft: Draft | null; kept: boolean }>({ key: null, draft: null, kept: false })
  if (draftKey !== loaded.key) {
    const edited = loaded.id === selected?.id && !samePlacement(draft, loaded.draft)
    const placement = placementOf(selected)
    setLoaded({ key: draftKey, id: selected?.id, draft: placement, kept: edited })
    if (!edited) setDraft(placement)
  }

  // Same "adjust state during render" pattern as draftKey above: a fresh
  // selection/revision must read as unready immediately, never for one
  // extra frame with the previous signature's stale ready=true.
  const previewKey = selected
    ? `${documentId}:${selected.id}:${description?.signature_revision ?? 0}`
    : null
  const [previewReady, setPreviewReady] = useState(false)
  const [lastPreviewKey, setLastPreviewKey] = useState<string | null>(null)
  if (previewKey !== lastPreviewKey) {
    setLastPreviewKey(previewKey)
    setPreviewReady(false)
  }
  const handlePreviewReadyChange = useCallback((ready: boolean) => setPreviewReady(ready), [])

  const dirty =
    !!draft &&
    !!selected &&
    (draft.page !== selected.page ||
      Math.abs(draft.x - (selected.x ?? 0)) > 1e-9 ||
      Math.abs(draft.y - (selected.y ?? 0)) > 1e-9 ||
      widthChanged(draft, selected))

  useEffect(() => {
    if (!dirty) return
    const handler = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [dirty])

  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false)
  const goBack = (): void => {
    if (dirty) setLeaveConfirmOpen(true)
    else navigate(-1)
  }

  const moveMutation = useMutation({
    mutationFn: () => {
      if (!description || !selected || !draft) throw new Error('nothing to save')
      if (!previewReady) throw new Error('signature preview is not ready yet')
      return api.moveSignature(documentId, selected.id, {
        signature_revision: description.signature_revision,
        package_revision: description.package_revision,
        source_sha256: description.source_sha256 ?? '',
        page: draft.page,
        x: draft.x,
        y: draft.y,
        // Only a changed width is sent; omitted, the server keeps the current size.
        ...(widthChanged(draft, selected) ? { width_pt: draft.widthPt } : {}),
      })
    },
    onMutate: () => ({ id: selected?.id, draft }),
    onSuccess: (updated: SignatureEditorRead, _vars, sent) => {
      // Saved: the next revision starts from the server's answer, not from what was sent.
      setLoaded((current) => current.id === sent.id ? { ...current, draft: sent.draft } : current)
      qc.setQueryData(['signature-editor', documentId, 'measured'], updated)
      void qc.invalidateQueries({ queryKey: ['signature-editor', documentId] })
      void qc.invalidateQueries({ queryKey: ['signature-history', documentId] })
      void qc.invalidateQueries({ queryKey: ['books'] })
      void qc.invalidateQueries({ queryKey: ['leaves'] })
      void qc.invalidateQueries({ queryKey: ['documents', documentId] })
      toast.success(t('signaturePlacement.saved'))
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'SIGNATURE_REVISION_CONFLICT') {
        toast.error(t('signaturePlacement.conflict'))
        void editorQuery.refetch()
      } else {
        toast.error(apiErrorMessage(err))
      }
    },
  })

  const identifyMutation = useMutation({
    mutationFn: (candidateId: string) => {
      if (!description) throw new Error('editor not loaded')
      return api.identifySignature(documentId, {
        signature_revision: description.signature_revision,
        package_revision: description.package_revision,
        source_sha256: description.source_sha256 ?? '',
        candidate_id: candidateId,
      })
    },
    onSuccess: (updated: SignatureEditorRead) => {
      qc.setQueryData(['signature-editor', documentId, 'measured'], updated)
      void qc.invalidateQueries({ queryKey: ['signature-editor', documentId] })
      void qc.invalidateQueries({ queryKey: ['signature-history', documentId] })
      toast.success(t('signaturePlacement.identified'))
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'SIGNATURE_REVISION_CONFLICT') {
        toast.error(t('signaturePlacement.conflict'))
        void editorQuery.refetch()
      } else {
        toast.error(apiErrorMessage(err))
      }
    },
  })

  const resetToDefault = (): void => {
    if (!selected || selected.default_page == null || selected.default_x == null || selected.default_y == null) return
    setDraft({
      page: selected.default_page,
      x: selected.default_x,
      y: selected.default_y,
      widthPt: selected.default_width_pt ?? selected.width_pt ?? 0,
    })
  }

  const reassignMutation = useMutation({
    mutationFn: (employeeId: string) => {
      if (!description || !selected) throw new Error('nothing to reassign')
      return api.reassignSignature(documentId, selected.id, {
        signature_revision: description.signature_revision,
        package_revision: description.package_revision,
        source_sha256: description.source_sha256 ?? '',
        employee_id: employeeId,
      })
    },
    onSuccess: (updated: SignatureEditorRead) => {
      qc.setQueryData(['signature-editor', documentId, 'measured'], updated)
      void qc.invalidateQueries({ queryKey: ['signature-editor', documentId] })
      void qc.invalidateQueries({ queryKey: ['signature-history', documentId] })
      void qc.invalidateQueries({ queryKey: ['books'] })
      void qc.invalidateQueries({ queryKey: ['documents', documentId] })
      toast.success(t('signaturePlacement.reassigned'))
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'SIGNATURE_REVISION_CONFLICT') {
        toast.error(t('signaturePlacement.conflict'))
        void editorQuery.refetch()
      } else {
        toast.error(apiErrorMessage(err))
      }
    },
  })

  const body = editorQuery.isPending ? (
    <div className="flex h-full min-h-[320px] items-center justify-center">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  ) : !description ? null : !placementMode && !identifyMode ? (
    <ErrorState
      message={
        description.unavailable_code
          ? t(`signaturePlacement.unavailable.${description.unavailable_code}`, {
              defaultValue: t('signaturePlacement.unavailable.default'),
            })
          : t('signaturePlacement.unavailable.default')
      }
    />
  ) : (
    <div className="flex min-h-0 flex-1 flex-col gap-3 sm:gap-4 md:flex-row">
      {/* On a phone the controls stack below, so cap the canvas at 56dvh to keep
          placement/confirm controls visible without excessive scrolling. */}
      <div
        className="flex max-h-[56dvh] min-h-[40dvh] flex-1 justify-center overflow-auto rounded-xl border border-hairline bg-surface p-3 md:max-h-none md:min-h-0 md:p-4"
        style={{ direction: 'ltr' }}
      >
        <div className="w-full">
          {placementMode && selected && draft ? (
            <PlacementCanvas
              key={previewKey}
              documentId={documentId}
              description={description}
              selected={selected}
              draft={draft}
              onDraftChange={setDraft}
              canAdjust={description.can_adjust}
              saving={moveMutation.isPending}
              onReadyChange={handlePreviewReadyChange}
            />
          ) : (
            <DocPdfCanvas pdfUrl={api.documentDownloadUrl(documentId, 'pdf')} sizing="fit" />
          )}
        </div>
      </div>

      <aside
        dir={isAr ? 'rtl' : 'ltr'}
        className="flex w-full shrink-0 flex-col gap-4 overflow-auto md:w-[300px]"
      >
        {placementMode && signatures.length > 1 && (
          <div className="flex flex-wrap gap-1.5 rounded-xl border border-hairline bg-surface p-2">
            {signatures.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setSelectedId(s.id)}
                className={cn(
                  'rounded-md px-2.5 py-1 text-[0.78em] font-medium pointer-coarse:min-h-[44px]',
                  s.id === selected?.id
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:bg-muted',
                )}
              >
                {t(`signaturePlacement.role.${s.role}`)}
              </button>
            ))}
          </div>
        )}
        {placementMode && selected && draft && (
          <PlacementControls
            pages={description.pages}
            selected={selected}
            draft={draft}
            dirty={dirty}
            saving={moveMutation.isPending}
            previewReady={previewReady}
            onDraftChange={setDraft}
            onReset={resetToDefault}
            onSave={() => {
              if (previewReady) moveMutation.mutate()
            }}
            onCancel={goBack}
            canReset={
              selected.default_page != null && selected.default_x != null && selected.default_y != null
            }
          />
        )}

        {placementMode && selected && isAdmin && (
          <ReassignPanel
            busy={reassignMutation.isPending}
            onReassign={(employeeId) => reassignMutation.mutate(employeeId)}
          />
        )}

        {identifyMode && description.candidates && (
          <IdentifyPanel
            documentId={documentId}
            candidates={description.candidates}
            busy={identifyMutation.isPending}
            onIdentify={(id) => identifyMutation.mutate(id)}
          />
        )}

        {historyQuery.data && historyQuery.data.items.length > 0 && (
          <HistoryPanel items={historyQuery.data.items} />
        )}
      </aside>
    </div>
  )

  return (
    <PlacementShell
      isAr={isAr}
      onBack={goBack}
      title={t('signaturePlacement.title')}
      body={
        <>
          {editorQuery.isError && <DashboardAlert className="mb-3 shrink-0" message={t('common.refreshFailed')} onRetry={editorQuery.refetch} />}
          {loaded.kept && dirty && <DashboardAlert className="mb-3 shrink-0" message={t('signaturePlacement.changedMeanwhile')} />}
          {body}
          <ConfirmDialog
            open={leaveConfirmOpen}
            onOpenChange={setLeaveConfirmOpen}
            title={t('signaturePlacement.unsavedTitle')}
            description={t('signaturePlacement.unsavedDesc')}
            confirmLabel={t('signaturePlacement.discard')}
            destructive
            onConfirm={() => navigate(-1)}
          />
        </>
      }
    />
  )
}

function PlacementShell({
  isAr,
  onBack,
  title,
  body,
}: {
  isAr: boolean
  onBack: () => void
  title: string
  body: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div dir={isAr ? 'rtl' : 'ltr'} className="flex flex-1 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 items-center gap-2.5 border-b border-hairline px-3 py-2.5 sm:gap-3 sm:px-6 sm:py-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-sm text-muted-foreground hover:bg-muted pointer-coarse:min-h-[44px] sm:min-h-0"
        >
          <ArrowLeft className={cn('h-4 w-4', isAr && 'rotate-180')} />
          {t('signaturePlacement.back')}
        </button>
        <div className="min-w-0">
          <h1 className="truncate text-base font-bold tracking-tight text-foreground sm:text-lg">{title}</h1>
          <p className="hidden text-[0.78em] text-muted-foreground sm:block">{t('signaturePlacement.scopeNote')}</p>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto p-3 sm:p-6">{body}</div>
    </div>
  )
}

function ErrorState({ message }: { message: string }): React.JSX.Element {
  return (
    <div className="flex h-full min-h-[240px] items-center justify-center px-4 text-center text-[0.9em] text-muted-foreground">
      {message}
    </div>
  )
}

interface DragState {
  startDraft: Draft
  grabOffsetX: number
  grabOffsetY: number
  widthPx: number
  heightPx: number
}

interface ResizeState {
  startDraft: Draft
  /** Pointer distance from the rectangle's bottom-right corner at grab time (content px). */
  cornerOffsetX: number
  cornerOffsetY: number
}

function PlacementCanvas({
  documentId,
  description,
  selected,
  draft,
  onDraftChange,
  canAdjust,
  saving,
  onReadyChange,
}: {
  documentId: number
  description: SignatureEditorRead
  selected: SignatureRead
  draft: Draft
  onDraftChange: (draft: Draft) => void
  canAdjust: boolean
  saving: boolean
  onReadyChange: (ready: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const rootRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<DragState | null>(null)
  const resizeRef = useRef<ResizeState | null>(null)
  const pagesRef = useRef<PageBox[]>([])
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [imageState, setImageState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [pdfReady, setPdfReady] = useState(false)
  const [retryToken, setRetryToken] = useState(0)

  // Same render-time key-reset pattern as the page's draftKey: a manual
  // Retry (retryToken bump) must read as 'loading' immediately, not for one
  // extra frame with the previous 'error' state — so this resets during
  // render rather than as a synchronous setState at the top of the effect.
  const requestKey = `${documentId}:${selected.id}:${description.signature_revision}:${retryToken}`
  const [lastRequestKey, setLastRequestKey] = useState(requestKey)
  if (requestKey !== lastRequestKey) {
    setLastRequestKey(requestKey)
    setImageState('loading')
    setImageUrl(null)
  }

  useEffect(() => {
    let cancelled = false
    let objectUrl: string | null = null
    api
      .fetchSignatureImageBlob(documentId, selected.id, description.signature_revision)
      .then((blob) => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setImageUrl(objectUrl)
      })
      .catch(() => {
        if (!cancelled) setImageState('error')
      })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [documentId, selected.id, description.signature_revision, retryToken])

  // Mirror DocPdfCanvas's own onReady-ref pattern: report readiness through a
  // ref so the effect doesn't need `onReadyChange` (a fresh closure every
  // parent render) in its dependency array.
  const onReadyChangeRef = useRef(onReadyChange)
  useEffect(() => {
    onReadyChangeRef.current = onReadyChange
  }, [onReadyChange])
  const previewReady = pdfReady && imageState === 'ready'
  useEffect(() => {
    onReadyChangeRef.current(previewReady)
  }, [previewReady])

  // Open where the signature is: the first time this preview becomes ready,
  // centre the overlay in view (it may be pages down). The canvas is keyed by
  // previewKey, so a fresh load, another signature, or a Save each scroll
  // once; drags, resizes, and later re-renders never do. Focus stays put.
  const overlayRef = useRef<HTMLDivElement>(null)
  const scrolledToSignatureRef = useRef(false)
  useEffect(() => {
    const overlay = overlayRef.current
    if (!previewReady || scrolledToSignatureRef.current || !overlay) return
    scrolledToSignatureRef.current = true
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    overlay.scrollIntoView({
      block: 'center',
      inline: 'nearest',
      behavior: reduceMotion ? 'auto' : 'smooth',
    })
  }, [previewReady])

  const interactive = canAdjust && previewReady && !saving
  const aspect = signatureAspect(selected)

  const backgroundUrl = api.signatureEditorBackgroundUrl(
    documentId,
    selected.id,
    description.signature_revision,
  )

  function pointFromEvent(e: React.PointerEvent): { cx: number; cy: number } | null {
    const root = rootRef.current
    if (!root) return null
    const r = root.getBoundingClientRect()
    return { cx: e.clientX - r.left, cy: e.clientY - r.top }
  }

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>): void {
    if (!interactive) return
    const imgRect = e.currentTarget.getBoundingClientRect()
    dragRef.current = {
      startDraft: draft,
      grabOffsetX: e.clientX - imgRect.left,
      grabOffsetY: e.clientY - imgRect.top,
      widthPx: imgRect.width,
      heightPx: imgRect.height,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>): void {
    const d = dragRef.current
    const point = pointFromEvent(e)
    if (!d || !point) return
    const box = pageAtPoint(pagesRef.current, point.cx, point.cy)
    if (!box) return
    const pos = dragToPosition(box, point.cx, point.cy, d.grabOffsetX, d.grabOffsetY, d.widthPx, d.heightPx)
    onDraftChange({ ...draft, page: box.page, x: pos.x, y: pos.y })
  }

  function onPointerUp(e: React.PointerEvent<HTMLDivElement>): void {
    const d = dragRef.current
    if (!d) return
    e.currentTarget.releasePointerCapture?.(e.pointerId)
    const point = pointFromEvent(e)
    const box = point ? pageAtPoint(pagesRef.current, point.cx, point.cy) : null
    if (!box) onDraftChange(d.startDraft) // dropped between pages — cancel
    dragRef.current = null
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>): void {
    if (!interactive) return
    const page = description.pages.find((p) => p.page === draft.page)
    if (!page) return
    const stepPt = e.shiftKey ? 10 : 1
    let dx = 0
    let dy = 0
    if (e.key === 'ArrowLeft') dx = -stepPt
    else if (e.key === 'ArrowRight') dx = stepPt
    else if (e.key === 'ArrowUp') dy = -stepPt
    else if (e.key === 'ArrowDown') dy = stepPt
    else return
    e.preventDefault()
    onDraftChange({
      ...draft,
      x: Math.max(0, Math.min(1 - (draft.widthPt / page.width_pt), draft.x + dx / page.width_pt)),
      y: Math.max(0, Math.min(1 - (draft.widthPt * aspect) / page.height_pt, draft.y + dy / page.height_pt)),
    })
  }

  // Corner handle: the top-left stays anchored and only the width follows the
  // pointer — the height is derived from the locked aspect ratio.
  function onResizePointerDown(e: React.PointerEvent<HTMLButtonElement>): void {
    if (!interactive) return
    const point = pointFromEvent(e)
    const box = pagesRef.current.find((p) => p.page === draft.page)
    const pageInfo = description.pages.find((p) => p.page === draft.page)
    if (!point || !box || !pageInfo) return
    const rect = placeSignature(
      box,
      draft.x,
      draft.y,
      draft.widthPt,
      draft.widthPt * aspect,
      pageInfo.width_pt,
      pageInfo.height_pt,
    )
    resizeRef.current = {
      startDraft: draft,
      cornerOffsetX: point.cx - (rect.left + rect.width),
      cornerOffsetY: point.cy - (rect.top + rect.height),
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  function onResizePointerMove(e: React.PointerEvent<HTMLButtonElement>): void {
    const r = resizeRef.current
    const point = pointFromEvent(e)
    if (!r || !point) return
    const box = pagesRef.current.find((p) => p.page === r.startDraft.page)
    const pageInfo = description.pages.find((p) => p.page === r.startDraft.page)
    if (!box || !pageInfo) return
    const requested = cornerDragWidthPt(
      box,
      box.left + r.startDraft.x * box.width,
      box.top + r.startDraft.y * box.height,
      point.cx - r.cornerOffsetX,
      point.cy - r.cornerOffsetY,
      aspect,
      pageInfo.width_pt,
    )
    onDraftChange({
      page: r.startDraft.page,
      ...resizeToWidth(r.startDraft, requested, aspect, pageInfo.width_pt, pageInfo.height_pt),
    })
  }

  function onResizePointerUp(e: React.PointerEvent<HTMLButtonElement>): void {
    if (!resizeRef.current) return
    e.currentTarget.releasePointerCapture?.(e.pointerId)
    resizeRef.current = null
  }

  function onResizeKeyDown(e: React.KeyboardEvent<HTMLButtonElement>): void {
    const grow = e.key === 'ArrowRight' || e.key === 'ArrowDown'
    const shrink = e.key === 'ArrowLeft' || e.key === 'ArrowUp'
    if (!grow && !shrink) return
    e.preventDefault()
    const pageInfo = description.pages.find((p) => p.page === draft.page)
    if (!interactive || !pageInfo) return
    const stepPt = (e.shiftKey ? 10 : 1) * (grow ? 1 : -1)
    onDraftChange({
      page: draft.page,
      ...resizeToWidth(draft, draft.widthPt + stepPt, aspect, pageInfo.width_pt, pageInfo.height_pt),
    })
  }

  return (
    <div className="relative">
      <DocPdfCanvas
        pdfUrl={backgroundUrl}
        onReady={() => setPdfReady(true)}
        renderOverlay={(pages) => {
          pagesRef.current = pages
          const box = pages.find((p) => p.page === draft.page)
          const pageInfo = description.pages.find((p) => p.page === draft.page)
          if (!box || !pageInfo || aspect <= 0) return null
          const rect = placeSignature(
            box,
            draft.x,
            draft.y,
            draft.widthPt,
            draft.widthPt * aspect,
            pageInfo.width_pt,
            pageInfo.height_pt,
          )
          return (
            <div ref={rootRef} className="pointer-events-none absolute inset-0">
              <div
                ref={overlayRef}
                role="img"
                aria-label={t('signaturePlacement.signatureLabel')}
                tabIndex={interactive ? 0 : -1}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onKeyDown={onKeyDown}
                className={cn(
                  'pointer-events-auto absolute touch-none rounded-sm',
                  previewReady && 'ring-2 ring-primary/70',
                  interactive &&
                    'cursor-grab focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:cursor-grabbing',
                )}
                style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
              >
                {imageUrl && imageState !== 'error' && (
                  <img
                    src={imageUrl}
                    alt=""
                    draggable={false}
                    className="h-full w-full select-none object-contain"
                    onLoad={(e) => {
                      const img = e.currentTarget
                      setImageState(img.naturalWidth > 0 && img.naturalHeight > 0 ? 'ready' : 'error')
                    }}
                    onError={() => setImageState('error')}
                  />
                )}
              </div>
              {canAdjust && previewReady && (
                // A sibling of the signature (never inside its role="img"),
                // centred on its physical bottom-right corner: the canvas is
                // pinned LTR and PDF coordinates never mirror. The hit target
                // (24 px, 32 px on touch) is larger than the drawn handle.
                <button
                  type="button"
                  aria-label={t('signaturePlacement.resizeHandle')}
                  disabled={!interactive}
                  onPointerDown={onResizePointerDown}
                  onPointerMove={onResizePointerMove}
                  onPointerUp={onResizePointerUp}
                  onPointerCancel={onResizePointerUp}
                  onKeyDown={onResizeKeyDown}
                  className="pointer-events-auto absolute flex size-6 -translate-x-1/2 -translate-y-1/2 cursor-nwse-resize touch-none items-center justify-center rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default pointer-coarse:size-8"
                  style={{ left: rect.left + rect.width, top: rect.top + rect.height }}
                >
                  <span
                    aria-hidden="true"
                    className="size-2.5 rounded-[3px] border-2 border-background bg-primary shadow pointer-coarse:size-3.5"
                  />
                </button>
              )}
            </div>
          )
        }}
      />
      {pdfReady && imageState === 'loading' && (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
          <span
            role="status"
            className="pointer-events-auto flex items-center gap-1.5 rounded-full bg-background/90 px-3 py-1 text-xs font-medium text-muted-foreground shadow"
          >
            <Loader2 className="h-3 w-3 animate-spin" />
            {t('signaturePlacement.previewLoading')}
          </span>
        </div>
      )}
      {pdfReady && imageState === 'error' && (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center px-4">
          <div
            role="alert"
            className="pointer-events-auto flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive shadow"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{t('signaturePlacement.previewFailed')}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 shrink-0 px-2 text-xs"
              onClick={() => setRetryToken((n) => n + 1)}
            >
              {t('common.retry')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

function PlacementControls({
  pages,
  selected,
  draft,
  dirty,
  saving,
  previewReady,
  onDraftChange,
  onReset,
  onSave,
  onCancel,
  canReset,
}: {
  pages: SignatureEditorRead['pages']
  selected: SignatureRead
  draft: Draft
  dirty: boolean
  saving: boolean
  previewReady: boolean
  onDraftChange: (draft: Draft) => void
  onReset: () => void
  onSave: () => void
  onCancel: () => void
  canReset: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const page = pages.find((p) => p.page === draft.page)
  const aspect = signatureAspect(selected)
  const leftMm = page ? ptToMm(draft.x * page.width_pt) : 0
  const topMm = page ? ptToMm(draft.y * page.height_pt) : 0

  function setLeftMm(mm: number): void {
    if (!page || page.width_pt <= 0) return
    const maxX = Math.max(0, 1 - draft.widthPt / page.width_pt)
    onDraftChange({ ...draft, x: Math.max(0, Math.min(maxX, mmToPt(mm) / page.width_pt)) })
  }

  function setTopMm(mm: number): void {
    if (!page || page.height_pt <= 0) return
    const maxY = Math.max(0, 1 - (draft.widthPt * aspect) / page.height_pt)
    onDraftChange({ ...draft, y: Math.max(0, Math.min(maxY, mmToPt(mm) / page.height_pt)) })
  }

  function setWidthMm(mm: number): void {
    if (!page) return
    onDraftChange({
      page: draft.page,
      ...resizeToWidth(draft, mmToPt(mm), aspect, page.width_pt, page.height_pt),
    })
  }

  return (
    <div className="rounded-xl border border-hairline bg-surface p-4">
      <div className="grid grid-cols-2 gap-3">
        <label className="col-span-2 flex flex-col gap-1 text-[0.78em] font-medium text-muted-foreground">
          {t('signaturePlacement.page')}
          <Select
            value={String(draft.page)}
            onValueChange={(v) => onDraftChange({ ...draft, page: Number(v) })}
            disabled={!previewReady || saving}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {pages.map((p) => (
                <SelectItem key={p.page} value={String(p.page)}>
                  {p.page}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <MmField
          label={t('signaturePlacement.left')}
          valueMm={leftMm}
          disabled={!previewReady || saving}
          onApplyMm={setLeftMm}
        />
        <MmField
          label={t('signaturePlacement.top')}
          valueMm={topMm}
          disabled={!previewReady || saving}
          onApplyMm={setTopMm}
        />
        <MmField
          label={t('signaturePlacement.width')}
          valueMm={ptToMm(draft.widthPt)}
          minMm={MIN_SIGNATURE_WIDTH_MM}
          disabled={!previewReady || saving}
          onApplyMm={setWidthMm}
        />
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="pointer-coarse:min-h-[44px]"
          disabled={!canReset || !previewReady || saving}
          onClick={onReset}
        >
          {t('signaturePlacement.reset')}
        </Button>
        <Button type="button" variant="ghost" size="sm" className="pointer-coarse:min-h-[44px]" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!dirty || saving || !previewReady}
          onClick={onSave}
          className="ms-auto pointer-coarse:min-h-[44px]"
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t('signaturePlacement.save')}
        </Button>
      </div>
      {selected.role && (
        <p className="mt-3 text-[0.72em] text-muted-foreground">
          {t(`signaturePlacement.role.${selected.role}`)}
        </p>
      )}
    </div>
  )
}

/** A millimetre field that keeps the raw text while it is being typed. A
 * controlled number field reformatted on every keystroke turns "3" into
 * "3.0", so "38" becomes "3.08". A finite value applies live (at or above
 * `minMm`, when given); blur applies the final text, which the setter clamps,
 * and the field then shows the draft again. When it is not being edited it
 * always shows `valueMm`, so Reset, Save and drags show up immediately. */
function MmField({
  label,
  valueMm,
  minMm,
  disabled,
  onApplyMm,
}: {
  label: string
  valueMm: number
  minMm?: number
  disabled: boolean
  onApplyMm: (mm: number) => void
}): React.JSX.Element {
  const [text, setText] = useState<string | null>(null)
  const parse = (raw: string): number | null => {
    const mm = Number(raw)
    return raw.trim() !== '' && Number.isFinite(mm) ? mm : null
  }
  return (
    <label className="flex flex-col gap-1 text-[0.78em] font-medium text-muted-foreground">
      {label}
      <Input
        type="number"
        inputMode="decimal"
        step="0.5"
        min={minMm}
        dir="ltr"
        value={text ?? valueMm.toFixed(1)}
        disabled={disabled}
        onChange={(e) => {
          setText(e.target.value)
          const mm = parse(e.target.value)
          if (mm !== null && (minMm === undefined || mm >= minMm)) onApplyMm(mm)
        }}
        onBlur={() => {
          const mm = text === null ? null : parse(text)
          if (mm !== null) onApplyMm(mm)
          setText(null)
        }}
      />
    </label>
  )
}

function IdentifyPanel({
  documentId,
  candidates,
  busy,
  onIdentify,
}: {
  documentId: number
  candidates: LegacyCandidateRead[]
  busy: boolean
  onIdentify: (candidateId: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [pending, setPending] = useState<string | null>(null)

  return (
    <div className="rounded-xl border border-hairline bg-surface p-4">
      <h2 className="mb-1 text-sm font-bold text-foreground">{t('signaturePlacement.identify')}</h2>
      <p className="mb-3 text-[0.76em] text-muted-foreground">{t('signaturePlacement.identifyHint')}</p>
      <div className="flex flex-col gap-2">
        {candidates.map((c) => (
          <button
            key={c.candidate_id}
            type="button"
            disabled={busy}
            onClick={() => setPending(c.candidate_id)}
            className="flex items-center gap-3 rounded-lg border border-hairline p-2 text-start hover:bg-muted disabled:opacity-50"
          >
            <CandidateThumb documentId={documentId} candidateId={c.candidate_id} />
            <span className="text-[0.78em] text-muted-foreground">
              {t('signaturePlacement.candidateSize', {
                w: Math.round(c.width_emu / 9525),
                h: Math.round(c.height_emu / 9525),
              })}
            </span>
          </button>
        ))}
      </div>
      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => !open && setPending(null)}
        title={t('signaturePlacement.identifyConfirmTitle')}
        description={t('signaturePlacement.identifyConfirmDesc')}
        confirmLabel={t('signaturePlacement.identify')}
        onConfirm={() => {
          if (pending) onIdentify(pending)
          setPending(null)
        }}
      />
    </div>
  )
}

function ReassignPanel({
  busy,
  onReassign,
}: {
  busy: boolean
  onReassign: (employeeId: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [employeeId, setEmployeeId] = useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)

  return (
    <div className="rounded-xl border border-hairline bg-surface p-4">
      <h2 className="mb-1 text-sm font-bold text-foreground">{t('signaturePlacement.reassign')}</h2>
      <p className="mb-3 text-[0.76em] text-muted-foreground">{t('signaturePlacement.reassignHint')}</p>
      <EmployeePicker
        selectedId={employeeId}
        onSelect={setEmployeeId}
        ariaLabel={t('signaturePlacement.reassign')}
      />
      <Button
        type="button"
        variant="commit"
        size="commit"
        disabled={!employeeId || busy}
        onClick={() => setConfirmOpen(true)}
        className="mt-3 w-full"
      >
        {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
        {t('signaturePlacement.reassign')}
      </Button>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('signaturePlacement.reassignConfirmTitle')}
        description={t('signaturePlacement.reassignConfirmDesc')}
        confirmLabel={t('signaturePlacement.reassign')}
        onConfirm={() => {
          if (employeeId) onReassign(employeeId)
          setConfirmOpen(false)
          setEmployeeId(null)
        }}
      />
    </div>
  )
}

function CandidateThumb({
  documentId,
  candidateId,
}: {
  documentId: number
  candidateId: string
}): React.JSX.Element {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    let objectUrl: string | null = null
    api
      .fetchSignatureCandidateImageBlob(documentId, candidateId)
      .then((blob) => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
      })
      .catch(() => {
        if (!cancelled) setUrl(null)
      })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [documentId, candidateId])
  return (
    <span className="flex h-12 w-16 shrink-0 items-center justify-center overflow-hidden rounded border border-hairline bg-surface-raised">
      {url ? (
        <img src={url} alt="" className="max-h-full max-w-full object-contain" />
      ) : (
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      )}
    </span>
  )
}

function HistoryPanel({
  items,
}: {
  items: SignatureHistoryItemRead[]
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const fmt = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })

  return (
    <div className="rounded-xl border border-hairline bg-surface p-4">
      <h2 className="mb-3 flex items-center gap-1.5 text-sm font-bold text-foreground">
        <HistoryIcon className="h-3.5 w-3.5" />
        {t('signaturePlacement.history')}
      </h2>
      <ol className="flex flex-col gap-2.5">
        {[...items].reverse().map((item) => (
          <li key={item.revision} className="text-[0.78em]">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              {item.action === 'move' && <Check className="h-3 w-3 text-success" />}
              {t(`signaturePlacement.historyAction.${item.action}`)}
              {item.before_geometry && item.after_geometry && (
                <span className="text-muted-foreground">
                  {t('signaturePlacement.historyPages', {
                    from: item.before_geometry.page,
                    to: item.after_geometry.page,
                  })}
                </span>
              )}
            </div>
            <div className="text-muted-foreground">{fmt.format(new Date(item.created_at))}</div>
            {(item.pdf_download_url || item.docx_download_url) && (
              <div className="mt-0.5 flex gap-2">
                {item.pdf_download_url && (
                  <a href={item.pdf_download_url} className="text-primary hover:underline">
                    PDF
                  </a>
                )}
                {item.docx_download_url && (
                  <a href={item.docx_download_url} className="text-primary hover:underline">
                    DOCX
                  </a>
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
    </div>
  )
}
