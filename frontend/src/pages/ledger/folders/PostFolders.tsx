import { useRef, useState, type RefObject } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Folder, FolderPlus, LockKeyhole, MoreHorizontal, Pencil, Plus, Share2, Trash2, Waypoints } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { bidi } from '@/lib/bidi'
import { pickEmployeeName } from '@/lib/employeeName'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { FolderButton } from '../outlook/FolderRail'
import { toastFolderError } from '../useBookFolders'
import { FolderRules } from './FolderRules'
import { FolderStructureDialog } from './FolderStructureDialog'
import { FOLDERS, POST_DRAG_TYPE, folderApi, folderTree, invalidateFolderData, useFolderRules, usePostFolders } from './folderApi'
import type { FolderDepartment, PostFolder } from './folderApi'

type EditAction = 'rename' | 'move' | 'delete' | 'audience'
type Editor = { department: string; action: 'new'; parentId: number | null } | {
  [Action in EditAction]: { department: string; action: Action; folder: PostFolder }
}[EditAction]
const ICON_BUTTON = 'flex min-h-8 min-w-8 items-center justify-center rounded-md text-rail-text hover:bg-rail-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11'

export function PostFolders({ selected, onSelect, department = null }: {
  selected: number | null
  onSelect: (id: number | null) => void
  department?: string | null
}): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const query = usePostFolders(department)
  const rules = useFolderRules('post')
  const [editor, setEditor] = useState<Editor | null>(null)
  const [dropTarget, setDropTarget] = useState<number | null>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const root = useRef<HTMLElement>(null)
  const groups = query.isError ? [] : query.data ?? []
  const current = editor && groups.find((group) => group.department === editor.department)
  const file = useMutation({
    mutationFn: ({ id, post }: { id: number; post: number }) => folderApi.file('post', [post], id),
    onSuccess: ({ changed, skipped }) => {
      if (skipped) {
        toast.error(t(`${FOLDERS}.fileError`), { description: t(`${FOLDERS}.filingSkipped`, { count: skipped }) })
      } else {
        invalidateFolderData(qc, 'post')
        toast.success(t(`${FOLDERS}.filed`, { count: changed }))
      }
    },
    onError: (error) => toastFolderError(t, error, `${FOLDERS}.fileError`),
  })
  function open(target: Editor, trigger?: HTMLElement): void {
    returnFocus.current = trigger ?? root.current?.querySelector<HTMLElement>(`[data-post-folder="${'folder' in target ? target.folder.id : target.parentId}"] button`) ?? null
    setEditor(target)
  }
  const visibleGroups = groups.filter(group => group.can_manage || group.folders.length > 0)
  // Nothing to open, manage or write rules for: no empty heading.
  if (query.isSuccess && rules.isSuccess && selected === null && !visibleGroups.length && !groups.some(group => group.can_make_rules) && !rules.data.length) return null
  return <section className="mx-1 mt-2 shrink-0 space-y-0.5 border-t border-rail-line! pt-2" aria-label={t(`${FOLDERS}.postFolders`)} ref={root}>
    <h3 className="px-1 pb-1 text-xs font-semibold text-rail-text">{t(`${FOLDERS}.postFolders`)}</h3>
    {selected !== null && <FolderButton icon={<Folder className="h-4 w-4" aria-hidden />} label={t(`${FOLDERS}.clearFolder`)} active={false} onClick={() => onSelect(null)} />}
    {query.isPending ? <p role="status" className="px-2 text-xs text-rail-faint">{t('common.loading')}</p>
      : query.isError ? <div className="space-y-1 px-2 text-xs" role="alert"><p>{t(`${FOLDERS}.loadError`)}</p>
        <button className="underline underline-offset-2" onClick={() => void query.refetch()} type="button">{t('ledger.booksDesk.retry')}</button></div>
        : !visibleGroups.length && <p className="px-2 text-xs text-rail-faint">{t(`${FOLDERS}.noDepartments`)}</p>}
    {visibleGroups.map((group) => {
      const name = pickEmployeeName({ name_en: group.name, name_ar: group.name_ar }, i18n.language)
      return <div key={group.department} className="space-y-0.5" aria-label={name} role="group">
      <div className="flex min-h-9 items-center justify-between gap-1 ps-1">
        <bdi className="min-w-0 break-words text-sm text-rail-text">{name}</bdi>
        {group.can_manage && <button type="button" className={ICON_BUTTON} title={t(`${FOLDERS}.newFolder`)} aria-label={t(`${FOLDERS}.newDepartmentFolder`, { department: bidi(name) })} onClick={(event) => open({ action: 'new', department: group.department, parentId: null }, event.currentTarget)}><Plus className="h-4 w-4" aria-hidden /></button>}
      </div>
      {visibleGroups.length === 1 && group.folders.length === 0 && <p className="px-2 pb-2 text-xs text-rail-faint">{t(`${FOLDERS}.emptyDepartment`)}</p>}
      {folderTree(group.folders).map(({ folder, depth, path }) => <div
        key={folder.id}
        data-post-folder={folder.id}
        className={cn('flex min-w-0 items-center gap-0.5 rounded-md', dropTarget === folder.id && 'bg-rail-2 outline-1 outline-rail-faint')}
        style={depth ? { marginInlineStart: Math.min(depth, 4) * 10 } : undefined}
        onDragOver={(event) => {
          if (!folder.can_file || !event.dataTransfer.types.includes(POST_DRAG_TYPE)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
          setDropTarget(folder.id)
        }}
        onDragLeave={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect()
          if (event.clientX <= bounds.left || event.clientX >= bounds.right || event.clientY <= bounds.top || event.clientY >= bounds.bottom) setDropTarget(null)
        }}
        onDrop={(event) => {
          if (!folder.can_file || !event.dataTransfer.types.includes(POST_DRAG_TYPE)) return
          event.preventDefault()
          setDropTarget(null)
          const post = Number(event.dataTransfer.getData(POST_DRAG_TYPE))
          if (Number.isSafeInteger(post) && post > 0) file.mutate({ id: folder.id, post })
        }}
      >
        <div className="min-w-0 flex-1" title={path.map(bidi).join(' / ')}>
          {folder.can_file ? <FolderButton icon={<Folder className="h-4 w-4" aria-hidden />} label={folder.name} active={selected === folder.id} count={folder.count} onClick={() => onSelect(folder.id)} />
            : <div className="flex min-h-9 items-center gap-2 px-2 text-xs text-rail-faint" title={t(`${FOLDERS}.managedOnly`)}><LockKeyhole className="h-3.5 w-3.5 shrink-0" aria-hidden /><bdi className="truncate">{folder.name}</bdi></div>}
        </div>
        {group.can_manage && <DropdownMenu dir={i18n.dir()}>
          <DropdownMenuTrigger asChild>
            <button type="button" className={ICON_BUTTON} aria-label={t(`${FOLDERS}.folderActions`, { name: bidi(folder.name) })}><MoreHorizontal className="h-4 w-4" aria-hidden /></button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={(event) => { if (editor) event.preventDefault() }}>
            <DropdownMenuItem onSelect={() => open({ action: 'new', department: group.department, parentId: folder.id })}><FolderPlus className="h-4 w-4" aria-hidden />{t(`${FOLDERS}.newSubfolder`)}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => open({ action: 'rename', department: group.department, folder })}><Pencil className="h-4 w-4" aria-hidden />{t(`${FOLDERS}.rename`)}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => open({ action: 'move', department: group.department, folder })}><Waypoints className="h-4 w-4" aria-hidden />{t(`${FOLDERS}.move`)}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => open({ action: 'audience', department: group.department, folder })}><Share2 className="h-4 w-4" aria-hidden />{t(`${FOLDERS}.audience`)}</DropdownMenuItem>
            <DropdownMenuItem variant="danger" onSelect={() => open({ action: 'delete', department: group.department, folder })}><Trash2 className="h-4 w-4" aria-hidden />{t(`${FOLDERS}.delete`)}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>)}
    </div>
    })}
    <FolderRules kind="post" workspaces={groups.filter((group) => group.can_make_rules).map((group) => ({
      department: group.department,
      label: pickEmployeeName({ name_en: group.name, name_ar: group.name_ar }, i18n.language),
      folders: group.folders.filter((folder) => folder.can_file),
    }))} />
    {editor && current?.can_manage && (editor.action === 'new' || editor.action === 'rename'
      ? <NameDialog key={`${editor.action}:${editor.action === 'new' ? editor.parentId : editor.folder.id}`} editor={editor} group={current} close={() => setEditor(null)} returnFocusRef={returnFocus} />
      : editor.action === 'audience'
        ? <AudienceDialog key={editor.folder.id} folder={editor.folder} close={() => setEditor(null)} returnFocusRef={returnFocus} />
        : <FolderStructureDialog key={`${editor.action}:${editor.folder.id}`} kind="post" action={editor.action} folder={editor.folder} folders={current.folders} onClose={() => setEditor(null)} returnFocusRef={returnFocus} onChange={() => { if (editor.action === 'delete' && selected === editor.folder.id) onSelect(null) }} />)}
  </section>
}

function NameDialog({ editor, group, close, returnFocusRef }: {
  editor: Extract<Editor, { action: 'new' }> | { action: 'rename'; department: string; folder: PostFolder }
  group: FolderDepartment
  close: () => void
  returnFocusRef: RefObject<HTMLElement | null>
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const [name, setName] = useState(editor.action === 'rename' ? editor.folder.name : '')
  const save = useMutation({
    mutationFn: () => editor.action === 'rename' ? folderApi.postRename(editor.folder.id, name.trim())
      : folderApi.postCreate(name.trim(), editor.department, editor.parentId),
    onSuccess: () => {
      invalidateFolderData(qc, 'post')
      toast.success(t(`${FOLDERS}.${editor.action === 'rename' ? 'renamed' : 'created'}`))
      close()
    },
    onError: (error) => toastFolderError(t, error, `${FOLDERS}.saveError`),
  })
  return <DialogRoot open onOpenChange={(value) => { if (!value && !save.isPending) close() }}>
    <DialogContent dir={i18n.dir()} returnFocusRef={returnFocusRef}>
      <DialogHeader className="pe-14">
        <DialogTitle>{t(`${FOLDERS}.${editor.action === 'rename' ? 'rename' : editor.parentId == null ? 'newFolder' : 'newSubfolder'}`)}</DialogTitle>
        <DialogDescription><bdi>{editor.action === 'rename' ? editor.folder.name : group.folders.find((folder) => folder.id === editor.parentId)?.name ?? pickEmployeeName({ name_en: group.name, name_ar: group.name_ar }, i18n.language)}</bdi></DialogDescription>
      </DialogHeader>
      <form onSubmit={(event) => { event.preventDefault(); if (name.trim() && !save.isPending) save.mutate() }}>
        <label className="block space-y-2 p-4 text-sm font-medium">
          <span>{t(`${FOLDERS}.name`)}</span><Input autoFocus dir="auto" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} disabled={save.isPending} onFocus={(event) => event.currentTarget.select()} />
        </label>
        <footer className="flex justify-end gap-2 border-t border-hairline p-3" aria-busy={save.isPending}>
          <Button type="button" variant="outline" disabled={save.isPending} onClick={close}>{t('common.cancel')}</Button>
          <Button type="submit" disabled={!name.trim() || save.isPending}>{t('common.save')}</Button>
        </footer>
      </form>
    </DialogContent>
  </DialogRoot>
}

function AudienceDialog({ folder, close, returnFocusRef }: {
  folder: PostFolder
  close: () => void
  returnFocusRef: RefObject<HTMLElement | null>
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const [draft, setDraft] = useState<{ userIds: number[] | null } | null>(null)
  const query = useQuery({ queryKey: ['ld-folders', 'post', 'audience', folder.id], queryFn: ({ signal }) => folderApi.audience(folder.id, signal) })
  const selected = draft ? draft.userIds : query.data?.user_ids ?? null
  const save = useMutation({
    mutationFn: (ids: number[] | null) => folderApi.setAudience(folder.id, ids),
    onSuccess: () => { invalidateFolderData(qc, 'post'); toast.success(t(`${FOLDERS}.audienceSaved`)); close() },
    onError: (error) => toastFolderError(t, error, `${FOLDERS}.saveError`),
  })
  return <DialogRoot open onOpenChange={(value) => { if (!value && !save.isPending) close() }}>
    <DialogContent dir={i18n.dir()} returnFocusRef={returnFocusRef}>
      <DialogHeader className="pe-14">
        <DialogTitle>{t(`${FOLDERS}.audience`)} · <bdi>{folder.name}</bdi></DialogTitle>
        <DialogDescription>{t(`${FOLDERS}.audienceHint`)}</DialogDescription>
      </DialogHeader>
      <div className="min-h-0 space-y-2 overflow-y-auto p-4">
        {query.isPending ? <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>
          : query.isError ? <div className="space-y-2 text-sm text-destructive" role="alert">
            <p>{t(`${FOLDERS}.loadError`)}</p><Button variant="outline" size="sm" onClick={() => void query.refetch()}>{t('ledger.booksDesk.retry')}</Button>
          </div> : <>
            {query.data.can_inherit && <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm pointer-coarse:min-h-11">
              <input type="checkbox" checked={selected === null} disabled={save.isPending} className="h-4 w-4 accent-primary" onChange={(event) => setDraft({ userIds: event.target.checked ? null : [] })} />
              {t(`${FOLDERS}.${folder.parent_id == null ? 'departmentAudience' : 'inheritAudience'}`)}
            </label>}
            {selected !== null && (query.data.people.length ? <ul className="divide-y divide-hairline rounded-md border border-hairline">
              {query.data.people.map((person) => <li key={person.id}>
                <label className="flex min-h-10 cursor-pointer items-center gap-2 px-3 text-sm pointer-coarse:min-h-11">
                  <input type="checkbox" checked={selected.includes(person.id)} disabled={save.isPending} className="h-4 w-4 shrink-0 accent-primary" onChange={(event) => setDraft({ userIds: event.target.checked ? [...selected, person.id] : selected.filter((id) => id !== person.id) })} />
                  <bdi className="min-w-0 break-words">{pickEmployeeName({ name_en: person.name, name_ar: person.name_ar }, i18n.language)}</bdi>
                </label>
              </li>)}
            </ul> : <p className="text-sm text-muted-foreground">{t(`${FOLDERS}.noAudienceMembers`)}</p>)}
          </>}
      </div>
      <footer className="flex justify-end gap-2 border-t border-hairline p-3" aria-busy={save.isPending}>
        <Button variant="outline" disabled={save.isPending} onClick={close}>{t('common.cancel')}</Button>
        <Button disabled={!draft || !query.isSuccess || selected?.length === 0 || save.isPending} onClick={() => save.mutate(selected)}>{t('common.save')}</Button>
      </footer>
    </DialogContent>
  </DialogRoot>
}
