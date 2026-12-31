import type { DeskSelection as Selection } from './useDeskSelection'
import { useTranslation } from 'react-i18next'
import { ListChecks, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { BulkActions } from './tasks/BulkActions'


export function SelectMode({ selection }: { selection: Selection }) {
  const { t } = useTranslation()
  const Icon = selection.active ? X : ListChecks
  const title = t(selection.active ? 'ledger.desk.stop' : 'ledger.desk.select')
  return <Button variant="ghost" className="size-11 shrink-0" title={title} aria-label={title} aria-pressed={selection.active}
    onClick={selection.active ? selection.stop : selection.start}><Icon className="size-5" aria-hidden /></Button>
}

export function SelectRow({ selection, id, label }: { selection: Selection; id: number; label: string }) {
  const { t } = useTranslation()
  if (!selection.active) return null
  return <label className="grid min-h-11 w-11 shrink-0 cursor-pointer place-items-center hover:bg-surface-tinted">
    <input type="checkbox" className="size-4 accent-primary" checked={selection.ids.includes(id)}
      aria-label={t('ledger.desk.pick', { label })} onChange={() => selection.toggle(id)} />
  </label>
}

export function SelectionBar({ selection, kind, department, canFile, onChange }: { selection: Selection; kind: 'record'|'post'; department?: string | null; canFile?: boolean; onChange: () => void }) {
  const { t } = useTranslation()
  if (!selection.active) return null
  return <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b bg-surface-tinted px-3 py-1 text-sm">
    {!selection.ids.length && <span role="status">{t('ledger.desk.selected', { total: 0 })}</span>}
    {!!selection.ids.length && <BulkActions kind={kind} department={department} canFile={canFile} ids={selection.ids} onChange={() => { selection.stop(); onChange() }} />}
  </div>
}
