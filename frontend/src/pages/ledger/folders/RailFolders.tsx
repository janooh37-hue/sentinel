import { useEffect, useId, useState, type ReactNode } from 'react'
import { ChevronDown, CircleAlert, FolderCog } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { useAuth } from '@/lib/authContext'
import { cn } from '@/lib/utils'

import { BOOK_DRAG_TYPE } from '../useBookFolders'
import { FOLDERS, POST_DRAG_TYPE, useFolderRules } from './folderApi'

const storageKey = (account: number): string => `gssg.ledger.folders.${account}`

/**
 * Folders and filing rules, closed until the person opens them, so the rail starts
 * with the boxes alone. The choice is kept per account on this device.
 */
export function RailFolders({ active, shared, children }: {
  /** The folder or filter in use here. Following one opens the section. */
  active: string | null
  /** The person has department folders, which carry their own rules. */
  shared: boolean
  children: ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const { user } = useAuth()
  const id = useId()
  const account = user?.id
  const [open, setOpen] = useState(() => {
    try { return account !== undefined && localStorage.getItem(storageKey(account)) === 'true' } catch { return false }
  })
  const [followed, setFollowed] = useState<string | null>(null)
  if (active !== followed) {
    setFollowed(active)
    if (active) setOpen(true)
  }
  // A dragged row needs somewhere to land, so the folders show until it is dropped.
  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    const start = (event: DragEvent): void => {
      if (event.dataTransfer?.types.some(type => type === BOOK_DRAG_TYPE || type === POST_DRAG_TYPE)) setDragging(true)
    }
    const end = (): void => setDragging(false)
    document.addEventListener('dragstart', start)
    document.addEventListener('dragend', end)
    document.addEventListener('drop', end)
    return () => {
      document.removeEventListener('dragstart', start)
      document.removeEventListener('dragend', end)
      document.removeEventListener('drop', end)
    }
  }, [])
  const record = useFolderRules('record')
  const post = useFolderRules('post', shared)
  const notices = [...record.data ?? [], ...post.data ?? []].filter(rule => rule.notice_unread).length
  const shown = open || dragging

  function toggle(): void {
    // A row removed mid-drag never reports its end, so a press also clears the drag.
    setDragging(false)
    setOpen(!shown)
    try { if (account !== undefined) localStorage.setItem(storageKey(account), String(!shown)) } catch { /* Kept for this visit only. */ }
  }
  return <div className="mt-auto shrink-0 pt-2">
    <button type="button" aria-expanded={shown} aria-controls={id} onClick={toggle}
      className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-start text-sm text-rail-text hover:bg-rail-2 xl:pointer-fine:min-h-9">
      <FolderCog aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 truncate">{t(`${FOLDERS}.section`)}</span>
      {!shown && notices > 0 && <span className="ms-auto flex items-center gap-1 text-xs"><CircleAlert aria-hidden className="size-3.5" /><span aria-hidden className="tabular-nums">{notices}</span><span className="sr-only">{t(`${FOLDERS}.newRuleNotices`, { count: notices })}</span></span>}
      <ChevronDown aria-hidden className={cn('size-4 shrink-0 transition-transform duration-200 motion-reduce:transition-none', (shown || !notices) && 'ms-auto', shown && 'rotate-180')} />
    </button>
    {/* Kept mounted: an open name editor or dialog must survive closing the section. */}
    <div id={id} hidden={!shown}>{children}</div>
  </div>
}
