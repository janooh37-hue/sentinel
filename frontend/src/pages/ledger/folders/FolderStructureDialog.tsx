import { useState, type RefObject } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { bidi } from '@/lib/bidi'
import { toast } from '@/lib/toast'
import { toastFolderError } from '../useBookFolders'
import { FOLDERS, folderApi, folderSelect, folderTree, invalidateFolderData, type FolderKind, type FolderNode } from './folderApi'

export function FolderStructureDialog({ kind, action, folder, folders, onClose, onChange, returnFocusRef }: {
  kind: FolderKind
  action: 'move' | 'delete'
  folder: FolderNode
  folders: readonly FolderNode[]
  onClose: () => void
  onChange: () => void
  returnFocusRef?: RefObject<HTMLElement | null>
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const removing = action === 'delete'
  const [target, setTarget] = useState(removing ? '' : String(folder.parent_id ?? ''))
  const [confirmed, setConfirmed] = useState(false)
  const destinations = folderTree(folders).filter(({ folder: candidate, ancestorIds }) => candidate.id !== folder.id && !ancestorIds.includes(folder.id))
  const save = useMutation({
    mutationFn: () => removing ? folderApi.remove(kind, folder.id, target ? Number(target) : null)
      : folderApi.move(kind, folder.id, target ? Number(target) : null),
    onSuccess: () => {
      invalidateFolderData(qc, kind)
      toast.success(t(`${FOLDERS}.${removing ? 'deleted' : 'moved'}`))
      onChange()
      onClose()
    },
    onError: (error) => toastFolderError(t, error, `${FOLDERS}.${removing ? 'deleteError' : 'saveError'}`),
  })
  const valid = removing ? confirmed : String(folder.parent_id ?? '') !== target
  return <DialogRoot open onOpenChange={(open) => { if (!open && !save.isPending) onClose() }}>
    <DialogContent dir={i18n.dir()} returnFocusRef={returnFocusRef}>
      <DialogHeader className="pe-14">
        <DialogTitle>{t(`${FOLDERS}.${removing ? 'deleteTitle' : 'moveTitle'}`, { name: bidi(folder.name) })}</DialogTitle>
        <DialogDescription>{t(`${FOLDERS}.${removing ? 'deleteHint' : 'moveHint'}`)}</DialogDescription>
      </DialogHeader>
      <form className="flex min-h-0 flex-col" onSubmit={(event) => { event.preventDefault(); if (valid && !save.isPending) save.mutate() }}>
        <div className="min-h-0 space-y-4 overflow-y-auto p-4">
          <label className="block space-y-2 text-sm font-medium">
            <span>{t(`${FOLDERS}.${removing ? 'deleteDestination' : 'parentFolder'}`)}</span>
            <select className={folderSelect} value={target} onChange={(event) => { setTarget(event.target.value); setConfirmed(false) }} disabled={save.isPending}>
              <option value="">{t(`${FOLDERS}.${removing ? 'unfileContents' : 'rootFolder'}`)}</option>
              {destinations.map(({ folder: candidate, path }) => <option key={candidate.id} value={candidate.id}>{path.map(bidi).join(' / ')}</option>)}
            </select>
          </label>
          {removing && <label className="flex min-h-11 cursor-pointer items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-primary" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} disabled={save.isPending} />
            <span>{t(`${FOLDERS}.${target ? 'confirmMoveContents' : 'confirmUnfileContents'}`)}</span>
          </label>}
        </div>
        <footer className="flex flex-wrap justify-end gap-2 border-t border-hairline p-3" aria-busy={save.isPending}>
          <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant={removing ? 'destructive' : 'default'} disabled={!valid || save.isPending}>{t(`${FOLDERS}.${removing ? 'delete' : 'move'}`)}</Button>
        </footer>
      </form>
    </DialogContent>
  </DialogRoot>
}
