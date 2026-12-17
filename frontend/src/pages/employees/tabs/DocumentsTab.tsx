/**
 * Documents tab — renders an employee's generated documents and directly filed
 * PDFs (`profile_pdfs` vault bucket) as a unified TAMM tile grid.
 */

import { AlertCircle, Pencil, RefreshCw, Trash2, Upload } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DocumentTile, type TileAccent, type TileVariant } from '@/components/ui/document-tile'
import { DocumentViewerDialog, type DocViewerItem } from '@/components/ui/document-viewer-dialog'
import type { RecentDocumentRead, VaultEntry } from '@/lib/api'
import { vaultPdfViewerItem, type PreviewDoc } from '@/lib/docPreview'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'

import { ProfilePdfActionDialog, type PdfAction } from './ProfilePdfActionDialog'
import { ProfilePdfUploadDialog } from './ProfilePdfUploadDialog'
import { VAULT_MANAGE_CAP } from './profilePdfNaming'

type DocumentsFilter = 'all' | 'uploaded' | 'generated'

const FILTERS: readonly DocumentsFilter[] = ['all', 'uploaded', 'generated']

const STATE_CHIP: Record<string, string> = {
  none: 'bg-warning-soft text-warning',
  pending: 'bg-warning-soft text-warning',
  approved: 'bg-success-soft text-success',
  returned: 'bg-info-soft text-info',
  rejected: 'bg-destructive/10 text-destructive',
}
const STATE_LABEL: Record<string, string> = {
  none: 'books.approval.stateDraft',
  pending: 'books.approval.statePending',
  approved: 'books.approval.stateApproved',
  returned: 'books.approval.stateReturned',
  rejected: 'books.approval.stateRejected',
}

/**
 * Best-effort visual classification of a `template_id`. Falls back to a plain
 * paper/primary tile when nothing matches.
 */
function tileConfig(templateId: string): { variant: TileVariant; accent: TileAccent } {
  const id = templateId.toLowerCase()
  if (id.includes('emirates') || id.includes('id_card')) return { variant: 'id-card', accent: 'primary' }
  if (id.includes('resign')) return { variant: 'paper', accent: 'accent' }
  if (id.includes('violation') || id.includes('warning')) return { variant: 'letter', accent: 'accent' }
  if (id.includes('acknowledg') || id.includes('clearance')) return { variant: 'paper', accent: 'success' }
  if (id.includes('leave')) return { variant: 'letter', accent: 'warning' }
  if (id.includes('hr_request')) return { variant: 'letter', accent: 'primary' }
  return { variant: 'paper', accent: 'primary' }
}

type GridEntry =
  | { kind: 'uploaded'; sortTime: number; key: string; entry: VaultEntry }
  | { kind: 'generated'; sortTime: number; key: string; doc: RecentDocumentRead }

function toTimestamp(value: string): number {
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? 0 : ms
}

interface Props {
  employeeId?: string
  docs: RecentDocumentRead[]
  employeeName: string
  /** Authorized total count of generated books (may exceed `docs.length`). */
  totalCount?: number
  /** Eligible filed PDFs from `profile_pdfs` vault folder. */
  filedPdfs?: VaultEntry[]
  vaultLoading?: boolean
  vaultError?: boolean
  onRetryVault?: () => void
  onPreviewDocs: (docs: PreviewDoc[], index?: number) => void
}

export function DocumentsTab({
  employeeId,
  docs,
  employeeName,
  totalCount,
  filedPdfs = [],
  vaultLoading = false,
  vaultError = false,
  onRetryVault,
  onPreviewDocs,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const canManageVault = has(VAULT_MANAGE_CAP) && Boolean(employeeId)

  const [filter, setFilter] = useState<DocumentsFilter>('all')
  const [uploadOpen, setUploadOpen] = useState(false)
  const [action, setAction] = useState<PdfAction | null>(null)
  const [filedFeedbackCount, setFiledFeedbackCount] = useState<number | null>(null)
  const [viewerItem, setViewerItem] = useState<DocViewerItem | null>(null)
  const uploadButtonRef = useRef<HTMLButtonElement>(null)
  const actionButtonRef = useRef<HTMLButtonElement>(null)

  const dateFmt = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language || 'en', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        numberingSystem: 'latn',
      }),
    [i18n.language],
  )

  const items = useMemo<GridEntry[]>(() => {
    const uploadedItems: GridEntry[] =
      filter === 'generated'
        ? []
        : filedPdfs.map((entry) => ({
            kind: 'uploaded',
            sortTime: toTimestamp(entry.modified),
            key: `uploaded:${entry.filename}`,
            entry,
          }))

    const generatedItems: GridEntry[] =
      filter === 'uploaded'
        ? []
        : docs.map((doc) => ({
            kind: 'generated',
            sortTime: toTimestamp(doc.created_at),
            key: `generated:${doc.id}`,
            doc,
          }))

    const combined = [...uploadedItems, ...generatedItems]
    combined.sort((a, b) => {
      if (b.sortTime !== a.sortTime) return b.sortTime - a.sortTime
      return a.key.localeCompare(b.key)
    })
    return combined
  }, [docs, filedPdfs, filter])

  const showsBooks = filter === 'all' || filter === 'generated'
  const isPartialBooks = showsBooks && totalCount !== undefined && docs.length < totalCount
  const showsVault = filter === 'all' || filter === 'uploaded'

  const emptyMessage =
    filter === 'uploaded'
      ? t('employee.docs.emptyUploaded')
      : filter === 'generated'
        ? t('employee.docs.emptyGenerated')
        : t('employee.docs.empty')

  return (
    <div className="space-y-4">
      {/* Header row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-bold tracking-tight text-foreground">
            {t('employee.tab.documents')}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t('employee.docs.scope')}
          </p>
        </div>

        {canManageVault && employeeId && (
          <Button
            ref={uploadButtonRef}
            type="button"
            onClick={() => {
              setFiledFeedbackCount(null)
              setUploadOpen(true)
            }}
            className="min-h-[44px] shrink-0 max-md:h-auto max-md:max-w-full max-md:py-2 max-md:leading-snug max-md:whitespace-normal"
          >
            <Upload className="h-4 w-4" aria-hidden />
            {t('employee.docs.upload.button')}
          </Button>
        )}
      </div>

      {/* Filter pills */}
      <div
        role="group"
        aria-label={t('employee.docs.filters.label')}
        className="flex flex-wrap items-center gap-1.5"
      >
        {FILTERS.map((key) => {
          const active = filter === key
          return (
            <button
              key={key}
              type="button"
              aria-pressed={active}
              onClick={() => {
                setFilter(key)
                setFiledFeedbackCount(null)
              }}
              className={cn(
                'inline-flex min-h-[36px] items-center rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 pointer-coarse:min-h-[44px] max-md:min-h-11 max-md:max-w-full max-md:wrap-anywhere',
                active
                  ? 'border-border bg-surface text-foreground shadow-2xs'
                  : 'border-transparent bg-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {t(`employee.docs.filters.${key}`)}
            </button>
          )
        })}
      </div>

      {/* Live status confirmation after filing */}
      {filedFeedbackCount !== null && (
        <p role="status" className="text-sm font-medium text-success max-md:wrap-anywhere">
          {t('employee.docs.upload.filedFeedback', {
            count: filedFeedbackCount,
            name: employeeName,
          })}
        </p>
      )}

      {/* Vault read error — kept distinct from empty state */}
      {showsVault && vaultError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden />
            <span>{t('employee.docs.vaultLoadError')}</span>
          </div>
          {onRetryVault && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={onRetryVault}
              className="min-h-[36px] pointer-coarse:min-h-[44px]"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden />
              {t('common.retry')}
            </Button>
          )}
        </div>
      )}

      {/* Grid or empty/loading states */}
      {items.length > 0 ? (
        <div className="grid grid-cols-1 items-start gap-4 max-md:wrap-anywhere sm:grid-cols-2 lg:grid-cols-4">
          {items.map((item) => {
            if (item.kind === 'uploaded') {
              const { entry } = item
              const uploadedChip = (
                <span className="inline-flex items-center rounded-full border border-hairline bg-surface-tinted px-2 py-0.5 text-[0.68em] font-semibold text-foreground/80">
                  {t('employee.docs.provenance.uploaded')}
                </span>
              )
              return (
                <div key={item.key} className="min-w-0">
                  <DocumentTile
                    compactOnPhone
                    variant="pdf"
                    type="PDF"
                    title={entry.filename}
                    meta={dateFmt.format(new Date(entry.modified))}
                    statusChip={uploadedChip}
                    onClick={
                      employeeId
                        ? () => setViewerItem(vaultPdfViewerItem(employeeId, entry))
                        : undefined
                    }
                  />
                  {canManageVault && (
                    <div role="group" aria-label={entry.filename} className="@container mt-1 flex flex-wrap justify-end gap-1">
                      <Button type="button" variant="ghost" size="sm" className="min-h-11 px-2"
                        onClick={(event) => {
                          actionButtonRef.current = event.currentTarget
                          setAction({ kind: 'rename', filename: entry.filename })
                        }}>
                        <Pencil className="hidden size-4 @min-[13rem]:block" aria-hidden />
                        {t('employee.docs.rename')}
                      </Button>
                      <Button type="button" variant="ghost" size="sm" className="min-h-11 px-2 text-destructive"
                        onClick={(event) => {
                          actionButtonRef.current = event.currentTarget
                          setAction({ kind: 'delete', filename: entry.filename })
                        }}>
                        <Trash2 className="hidden size-4 @min-[13rem]:block" aria-hidden />
                        {t('common.delete')}
                      </Button>
                    </div>
                  )}
                </div>
              )
            }

            const { doc: d } = item
            const cfg = tileConfig(d.template_id)
            const state = d.approval_state ?? undefined
            const chip = state ? (
              <span
                className={`inline-flex items-center rounded-full px-2 py-0.5 text-[0.68em] font-semibold ${STATE_CHIP[state] ?? 'bg-surface-tinted text-muted-foreground'}`}
              >
                {t(STATE_LABEL[state] ?? state)}
              </span>
            ) : undefined
            return (
              <DocumentTile
                key={item.key}
                compactOnPhone
                variant={cfg.variant}
                accent={cfg.accent}
                type={d.template_id.replace(/_/g, ' ')}
                title={d.ref_number || d.template_id}
                meta={dateFmt.format(new Date(d.created_at))}
                statusChip={chip}
                onClick={() =>
                  onPreviewDocs([{ id: d.id, name: d.ref_number || d.template_id }])
                }
              />
            )
          })}
        </div>
      ) : showsVault && vaultLoading ? (
        <div className="rounded-2xl bg-surface p-12 text-center text-sm text-muted-foreground">
          {t('common.loading')}
        </div>
      ) : showsVault && vaultError ? null : (
        <div className="rounded-2xl bg-surface p-12 text-center text-sm text-muted-foreground">
          {emptyMessage}
        </div>
      )}

      {/* Recent-books hint — only in views showing books */}
      {isPartialBooks && (
        <div className="mt-3 text-center text-[0.8em] text-muted-foreground">
          {t('employee.docs.showingRecentBooks', {
            shown: docs.length,
            total: totalCount,
          })}
        </div>
      )}

      {canManageVault && employeeId && (
        <ProfilePdfUploadDialog
          open={uploadOpen}
          onOpenChange={setUploadOpen}
          employeeId={employeeId}
          employeeName={employeeName}
          returnFocusRef={uploadButtonRef}
          onUploaded={(filedCount) => {
            setFilter((prev) => (prev === 'generated' ? 'all' : prev))
            setFiledFeedbackCount(filedCount)
          }}
        />
      )}

      {canManageVault && employeeId && action && (
        <ProfilePdfActionDialog
          action={action}
          employeeId={employeeId}
          returnFocusRef={actionButtonRef}
          onClose={(saved) => {
            if (saved) {
              setFiledFeedbackCount(null)
              actionButtonRef.current = uploadButtonRef.current
            }
            setAction(null)
          }}
        />
      )}

      {viewerItem && (
        <DocumentViewerDialog
          items={[viewerItem]}
          onClose={() => setViewerItem(null)}
        />
      )}
    </div>
  )
}
