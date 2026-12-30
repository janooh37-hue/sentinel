import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderInput, FolderTree } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { bidi } from '@/lib/bidi'
import { useAuth } from '@/lib/authContext'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { toastFolderError } from '../useBookFolders'
import { FOLDERS, folderApi, folderSelect, invalidateFolderData, type FolderKind } from './folderApi'

interface FolderActionsProps {
  kind: FolderKind
  ids: number[]
  onChange: () => void
  /** Icon only on phones, for a crowded toolbar. */
  compact?: boolean
  /** Name the department folders, beside another filing button for the Record. */
  departments?: boolean
}

export function FolderActions({ kind, ids, onChange, compact, departments }: FolderActionsProps): React.JSX.Element | null {
  if (ids.length === 0) return null
  const selected = [...new Set(ids)]
  return <FilingPicker key={`${kind}:${selected.join(',')}`} kind={kind} ids={selected} onChange={onChange} compact={compact} departments={departments} />
}

function FilingPicker({ kind, ids, onChange, compact, departments }: FolderActionsProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { user } = useAuth()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const label = t(`${FOLDERS}.${departments ? 'fileDepartment' : 'file'}`)
  const Icon = departments ? FolderTree : FolderInput
  const [target, setTarget] = useState('')
  const choices = useQuery({
    queryKey: ['ld-folders', kind, 'choices', user?.id, ids],
    queryFn: ({ signal }) => folderApi.choices(kind, ids, signal),
    enabled: open,
  })
  const selected = choices.data?.find((folder) => folder.id === Number(target))
  const file = useMutation({
    mutationFn: ({ id, remove }: { id: number; remove: boolean }) => folderApi.file(kind, ids, id, remove),
    onSuccess: ({ changed, unchanged, skipped }, { remove }) => {
      invalidateFolderData(qc, kind)
      setOpen(false)
      const description = skipped > 0 ? t(`${FOLDERS}.filingSkipped`, { count: skipped })
        : unchanged && !changed ? t(`${FOLDERS}.nothingChanged`) : undefined
      toast.success(t(`${FOLDERS}.${remove ? 'unfiled' : 'filed'}`, { count: changed }), { description })
      onChange()
    },
    onError: (error) => toastFolderError(t, error, `${FOLDERS}.fileError`),
  })
  return (
    <DialogRoot open={open} onOpenChange={(next) => { if (!file.isPending) setOpen(next) }}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" className={cn('pointer-coarse:min-h-11', compact && 'max-sm:w-11 max-sm:px-0')}><Icon className="h-4 w-4 rtl:-scale-x-100" aria-hidden /><span className={compact ? 'max-sm:sr-only' : undefined}>{label}</span></Button>
      </DialogTrigger>
      <DialogContent dir={i18n.dir()}>
        <DialogHeader className="pe-14">
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>{t(`${FOLDERS}.${kind === 'post' ? 'postFilingHint' : 'recordFilingHint'}`)}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-y-auto p-4">
          {choices.isPending ? <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>
            : choices.isError ? <div role="alert" className="space-y-2">
              <p className="text-sm text-destructive">{t(`${FOLDERS}.loadError`)}</p>
              <Button size="sm" variant="outline" onClick={() => void choices.refetch()}>{t('ledger.booksDesk.retry')}</Button>
            </div>
              : !choices.data.length ? <p className="text-sm text-muted-foreground">{t(`${FOLDERS}.noDestinations`)}</p>
                : <label className="block space-y-2 text-sm font-medium">
                  <span>{t(`${FOLDERS}.destination`)}</span>
                  <select className={folderSelect} value={target} onChange={(event) => setTarget(event.target.value)} disabled={file.isPending}>
                    <option value="">{t(`${FOLDERS}.chooseFolder`)}</option>
                    {choices.data.map((folder) => {
                      const area = kind === 'record' ? t(`ledger.booksDesk.folders.${folder.team ? 'team' : 'personal'}`)
                        : (i18n.language.startsWith('ar') && folder.department_name_ar) || folder.department_name || folder.department
                      return <option key={folder.id} value={folder.id}>
                        {[...(area ? [area] : []), ...folder.names].map(bidi).join(' / ')}
                      </option>
                    })}
                  </select>
                </label>}
          {selected && selected.eligible < ids.length && <p className="text-sm text-muted-foreground" role="status">{t(`${FOLDERS}.filingSkipped`, { count: ids.length - selected.eligible })}</p>}
        </div>
        <footer className="flex flex-wrap justify-end gap-2 border-t border-hairline p-3" aria-busy={file.isPending}>
          <Button variant="ghost" disabled={file.isPending} onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
          {selected && selected.filed > 0 && <Button variant="outline" disabled={file.isPending} onClick={() => file.mutate({ id: selected.id, remove: true })}>{t(`${FOLDERS}.removeFiling`)}</Button>}
          <Button disabled={!selected || selected.eligible === selected.filed || file.isPending} onClick={() => { if (selected) file.mutate({ id: selected.id, remove: false }) }}>{t(`${FOLDERS}.addFiling`)}</Button>
        </footer>
      </DialogContent>
    </DialogRoot>
  )
}
