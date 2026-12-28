/**
 * What the people and vehicles editors share: reading several scans, pasting from a
 * spreadsheet, adding a blank row, and wording already used on other permits.
 */
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ClipboardPaste, Plus, ScanLine } from 'lucide-react'

import { api, type PermitSuggestions } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { readWhileAllowed } from './lostAccess'
import { scanInputCls } from './ScanSlot'

const actionCls = 'h-11 md:h-9'

/** The ways to fill the list. Scans can also be dropped anywhere on it. */
export function RosterTools({
  labels,
  pasted,
  onPasted,
  onPaste,
  onFiles,
  onAdd,
  children,
}: {
  labels: { scan: string; paste: string; pasteHelp: string; pasteAdd: string; add: string }
  /** Text pasted but not added yet. The parent holds it, so it can say it is still there. */
  pasted: string
  onPasted: (text: string) => void
  onPaste: () => void
  onFiles: (files: File[]) => void
  onAdd: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  // Reading and attaching a scan both need this right.
  const canScan = useCapabilities().has('permits.edit')
  const [pasteOpen, setPasteOpen] = useState(false)
  const [dropping, setDropping] = useState(false)
  const pasting = pasteOpen || pasted !== ''
  const pasteId = useId()

  return (
    <div
      className={cn('flex flex-col gap-3 rounded-lg', dropping && 'outline-2 outline-offset-4 outline-dashed outline-ring')}
      onDragOver={(e) => {
        if (!canScan || !e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        setDropping(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={(e) => {
        if (!canScan || !e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        setDropping(false)
        onFiles(Array.from(e.dataTransfer.files).filter((file) => /^image\/|^application\/pdf$/.test(file.type)))
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        {canScan && (
          <label
            className={cn(
              buttonVariants({ variant: 'outline', size: 'sm' }),
              actionCls,
              'relative cursor-pointer focus-within:ring-2 focus-within:ring-ring',
            )}
          >
            <ScanLine className="me-1.5 h-4 w-4" aria-hidden />
            {labels.scan}
            <input
              type="file"
              multiple
              accept="image/*,application/pdf"
              className={scanInputCls}
              onChange={(e) => {
                onFiles(Array.from(e.target.files ?? []))
                e.target.value = ''
              }}
            />
          </label>
        )}
        <Button type="button" variant="outline" size="sm" className={actionCls} aria-expanded={pasting} onClick={() => setPasteOpen(!pasting)}>
          <ClipboardPaste className="me-1.5 h-4 w-4" aria-hidden />
          {labels.paste}
        </Button>
        <Button type="button" variant="outline" size="sm" className={actionCls} onClick={onAdd}>
          <Plus className="me-1.5 h-4 w-4" aria-hidden />
          {labels.add}
        </Button>
        {canScan && <span className="text-xs text-muted-foreground max-lg:hidden">{t('permits.roster.dropHint')}</span>}
      </div>

      {pasting && (
        <div className="flex flex-col gap-2 rounded-lg bg-surface-tinted p-3">
          <label htmlFor={pasteId} className="text-xs text-muted-foreground">
            {labels.pasteHelp}
          </label>
          <textarea
            id={pasteId}
            dir="auto"
            rows={4}
            autoFocus
            value={pasted}
            onChange={(e) => {
              setPasteOpen(true)
              onPasted(e.target.value)
            }}
            className="w-full rounded-md border border-input bg-surface px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <Button
            type="button"
            size="sm"
            className={cn(actionCls, 'self-end')}
            disabled={!pasted.trim()}
            onClick={() => {
              onPaste()
              onPasted('')
              setPasteOpen(false)
            }}
          >
            {labels.pasteAdd}
          </Button>
        </div>
      )}
      {children}
    </div>
  )
}

/** Lists for `<input list={`${id}-${field}`}>`. Typing something new stays possible. */
export function RosterSuggestions({ id, fields }: { id: string; fields: readonly (keyof PermitSuggestions)[] }): React.JSX.Element {
  const qc = useQueryClient()
  const { data } = useQuery({
    queryKey: ['permits-suggestions'],
    queryFn: () => readWhileAllowed(qc, () => api.permitSuggestions()),
    staleTime: 5 * 60_000,
  })
  return (
    <>
      {fields.map((field) => (
        <datalist key={field} id={`${id}-${field}`}>
          {data?.[field]?.map((value) => <option key={value} value={value} />)}
        </datalist>
      ))}
    </>
  )
}
