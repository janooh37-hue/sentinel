import { PackagePlus, Pencil, Plus, Send } from 'lucide-react'
import { useMemo, useState, type ReactNode, type RefObject } from 'react'
import { useSearchParams } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import type { ArmoryPaperRead, ArmorySafeRead } from '@/lib/api'

import { ArmoryReadFailure } from './ArmoryReadFailure'
import { ArmoryShell } from './ArmoryShell'
import { useArmoryLocale } from './armoryFormat'
import { isArmoryAccessError, useArmoryCacheLifecycle, useArmorySafes } from './armoryQueries'
import { ARMORY_NO_DETAIL, patchArmoryParams, readArmoryId, readArmoryTab } from './armoryUrl'
import { ArmorySafeDialog } from './dialogs/ArmorySafeDialog'
import { ItemDialog } from './items/ItemDialog'
import { ItemsPane } from './items/ItemsPane'
import { ReceiveStockDialog } from './items/ReceiveStockDialog'
import { GuardsPane } from './licences/GuardsPane'
import { HandOutDialog } from './papers/HandOutDialog'
import { PapersPane } from './papers/PapersPane'

type Task = 'handOut' | 'receive' | 'item' | 'addSafe' | 'editSafe'

/** Resolved when a dialog closes: its opener may have left the page by then. */
function returnFocus(opener: HTMLElement | null): RefObject<HTMLElement | null> {
  return { get current() { return opener?.isConnected ? opener : document.getElementById('armory-title') } }
}

export function ArmoryPage(): React.JSX.Element | null {
  const { principal, canView, canEdit, isLoading } = useArmoryCacheLifecycle()
  // Keyed by the signed-in user, so no draft survives an account change.
  return canView && !isLoading ? <ArmoryStore key={principal} canEdit={canEdit} /> : null
}

function ArmoryStore({ canEdit }: { canEdit: boolean }): React.JSX.Element {
  const { t } = useArmoryLocale()
  const [params, setParams] = useSearchParams()
  const query = useArmorySafes()
  // A denied read is evicted and would then look unread, so the denial stays until the safes load again.
  const [refused, setRefused] = useState(false)
  if (!refused && isArmoryAccessError(query.error)) setRefused(true)
  else if (refused && query.isSuccess) setRefused(false)
  const denied = refused || isArmoryAccessError(query.error)
  const safes: ArmorySafeRead[] = query.data ?? []
  const tab = readArmoryTab(params)
  const safe = safes.find(row => row.id === readArmoryId(params, 'safe')) ?? null
  const safeId = safe?.id ?? null
  const editable = canEdit && !denied
  // The safe and item belong to the click, not to wherever the URL points later.
  const [task, setTask] = useState<{ kind: Task; opener: HTMLElement; safe: ArmorySafeRead | null; itemId: number | null } | null>(null)
  // A form closed by lost access does not come back by itself.
  if (task !== null && !editable) setTask(null)
  /** The saved message, shown while its result is the open record. */
  const [status, setStatus] = useState<{ text: string; at: string } | null>(null)
  const opener = task?.opener ?? null
  const focusRef = useMemo(() => returnFocus(opener), [opener])

  const start = (kind: Task) => (event: React.MouseEvent<HTMLElement>) => { setStatus(null); setTask({ kind, opener: event.currentTarget, safe, itemId: readArmoryId(params, 'item') }) }
  const close = () => setTask(null)
  function selectSafe(next: number | null) {
    setStatus(null)
    setParams(previous => patchArmoryParams(previous, { ...ARMORY_NO_DETAIL, safe: next }))
  }
  function saved(message: string, patch: Parameters<typeof patchArmoryParams>[1]) {
    const next = patchArmoryParams(params, { ...ARMORY_NO_DETAIL, ...patch })
    setStatus({ text: t(`assets.armory.${message}`), at: next.toString() })
    setParams(next)
    close()
  }
  /** A saved paper opens itself: the next step is to print it and upload the signed copy. */
  function openPaper(paper: ArmoryPaperRead) {
    // The form can save in another safe than the open one: follow it, or the list would miss the paper.
    saved(paper.kind === 'handing' ? 'savedHanding' : 'savedReceipt', { q: null, tab: 'papers', paper: paper.id, ...(safeId === null ? {} : { safe: paper.safe.id }) })
  }

  const addSafe = <Button type="button" variant={safes.length ? 'ghost' : 'default'} className="min-h-11" onClick={start('addSafe')}><Plus className="size-4" aria-hidden />{t('assets.armory.addSafe')}</Button>
  let pane: ReactNode
  if (tab === 'licences' && !denied) {
    pane = <GuardsPane />
  } else if (query.isError && !query.data) {
    pane = <ArmoryReadFailure query={query} className="rounded-lg border border-border bg-surface p-4" />
  } else if (!query.data) {
    pane = <p role="status" className="rounded-lg border border-border bg-surface p-4 text-sm text-muted-foreground">{t('assets.armory.loadingText')}</p>
  } else if (safes.length === 0) {
    pane = <div className="flex flex-col items-center rounded-lg border border-border bg-surface pb-8">
      <EmptyState message={t('assets.armory.noSafes')} description={t(editable ? 'assets.armory.noSafesEditor' : 'assets.armory.noSafesViewer')} className="px-4 py-8" />
      {editable && addSafe}
    </div>
  } else {
    pane = tab === 'store' ? <ItemsPane safeId={safeId} safes={safes} /> : <PapersPane key={params.get('q')} safeId={safeId} onWork={() => setStatus(null)} />
  }

  return <ArmoryShell tab={tab} params={params} safes={safes} safeId={safeId} onSafeChange={selectSafe} status={status?.at === params.toString() ? status.text : null}
    safeActions={editable && tab === 'store' && <>
      {safe && <Button type="button" variant="ghost" className="min-h-11" onClick={start('editSafe')}><Pencil className="size-4" aria-hidden />{t('assets.armory.editSafe')}</Button>}
      {addSafe}
      <Button type="button" variant="ghost" className="min-h-11" onClick={start('item')}><Plus className="size-4" aria-hidden />{t('assets.armory.addItem')}</Button>
    </>}
    actions={editable && safes.length > 0 && tab !== 'licences' && <>
      <Button type="button" variant="secondary" className="min-h-11" onClick={start('receive')}><PackagePlus className="size-4" aria-hidden />{t('assets.armory.receiveStock')}</Button>
      <Button type="button" className="min-h-11" onClick={start('handOut')}><Send className="size-4 rtl:-scale-x-100" aria-hidden />{t('assets.armory.handOut')}</Button>
    </>}>
    {pane}
    {editable && task?.kind === 'handOut' && <HandOutDialog safes={safes} safeId={safeId} returnFocusRef={focusRef} onClose={close} onSaved={openPaper} />}
    {editable && task?.kind === 'receive' && <ReceiveStockDialog safes={safes} safeId={safeId} itemId={task.itemId} returnFocusRef={focusRef} onClose={close} onSaved={openPaper} />}
    {editable && task?.kind === 'item' && <ItemDialog item={null} returnFocusRef={focusRef} onClose={close} onSaved={item => saved('savedItem', { item: item.id })} />}
    {editable && (task?.kind === 'addSafe' || task?.kind === 'editSafe') && <ArmorySafeDialog safe={task.kind === 'editSafe' ? task.safe : null} live={safes.find(row => row.id === task.safe?.id)} returnFocusRef={focusRef} onClose={close}
      onSaved={row => saved('savedSafe', { safe: row.id, item: row.id === safeId ? readArmoryId(params, 'item') : null })} />}
  </ArmoryShell>
}
