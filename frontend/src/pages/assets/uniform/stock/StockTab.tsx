import { Fragment, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { UniformArt } from '@/components/UniformArt'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { type UniformItemRead } from '@/lib/api'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIsMobile } from '@/lib/useIsMobile'
import { cn } from '@/lib/utils'
import { useUniformItems, useUniformSummary } from '../uniformQueries'
import { HolderChips } from './HolderChips'
import { AddItemDialog } from './AddItemDialog'
import { ItemEditorDialog } from './ItemEditorDialog'
import { ReceiveStockDialog } from './ReceiveStockDialog'
import { StockHistory } from './StockHistory'

interface Props {
  onHandOut: (opener: HTMLButtonElement, itemId: number) => void
  changedSizes?: number[]
  changeSequence?: number
}

export function StockTab({ onHandOut, changedSizes = [], changeSequence = 0 }: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const mobile = useIsMobile()
  const editable = useCapabilities().has('uniform.edit')
  const query = useUniformItems()
  const summary = useUniformSummary()
  const [dialog, setDialog] = useState<{ kind: 'add' | 'edit' | 'receive' | 'history'; item?: UniformItemRead } | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const [catalogueChange, setCatalogueChange] = useState<{ sizes: number[]; sequence: number }>({ sizes: [], sequence: 0 })
  const previousDraft = useRef(false)

  if (!editable && dialog !== null && dialog.kind !== 'history') setDialog(null)

  useEffect(() => {
    const revokedDraft = previousDraft.current && !editable
    previousDraft.current = dialog !== null && dialog.kind !== 'history'
    if (!revokedDraft) return
    opener.current = document.getElementById('uniform-title')
    const frame = requestAnimationFrame(() => opener.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [dialog, editable])

  function openDialog(kind: 'add' | 'edit' | 'receive' | 'history', trigger: HTMLButtonElement, item?: UniformItemRead) {
    opener.current = trigger
    setDialog({ kind, item })
  }
  function stockSaved(sizeIds: number[]) {
    setCatalogueChange(previous => ({ sizes: sizeIds, sequence: previous.sequence + 1 }))
  }
  const items = query.data?.filter(item => !item.archived_at) ?? []
  const out = items.flatMap(item => {
    const sizes = item.sizes.filter(size => !size.archived_at && size.on_hand === 0)
    return sizes.length ? [{ item, sizes }] : []
  })
  const name = (item: UniformItemRead) => i18n.language.startsWith('ar') ? item.name_ar : item.name_en
  const identify = (item: UniformItemRead) => <div className="flex min-w-0 items-center gap-3 [overflow-wrap:anywhere]"><UniformArt kind={item.drawing} size={48} className="shrink-0" />
    <div className="min-w-0"><span dir="auto" className="block text-sm font-semibold">{name(item)}</span><span dir="auto" className="block text-xs text-muted-foreground">{i18n.language.startsWith('ar') ? item.description_ar : item.description_en}</span>
      {item.tracking === 'holder' && <span className="block text-xs text-muted-foreground">{t('assets.uniform.heldBy', { count: item.holders.length })}</span>}
    </div>
  </div>
  const balance = (item: UniformItemRead) => item.tracking === 'holder' ? <span className="text-muted-foreground">—</span> : <bdi dir="ltr" className="font-semibold tabular-nums">{item.sizes.reduce((sum, size) => sum + (size.archived_at ? 0 : size.on_hand), 0)}</bdi>
  const detail = (item: UniformItemRead) => item.tracking === 'holder' ? <HolderChips holders={item.holders} onGive={opener => onHandOut(opener, item.id)} /> : <ul aria-label={t('assets.uniform.bySize')} className="flex flex-wrap gap-1.5">
    {item.sizes.filter(size => !size.archived_at).map(size => <li key={size.id} data-stock-size={size.id}
      className={cn('relative flex min-w-11 flex-col items-center overflow-hidden rounded-md px-2 py-1.5', size.on_hand === 0 ? 'border border-dashed text-muted-foreground' : size.is_low ? 'bg-warning-soft' : 'bg-surface-tinted')}>
      <span className="text-xs text-muted-foreground">{size.label === 'one' ? t('assets.uniform.oneSize') : <bdi dir="ltr">{size.label}</bdi>}</span>
      <bdi dir="ltr" className="text-sm font-semibold tabular-nums">{size.on_hand}</bdi>
      {size.is_low && size.on_hand > 0 && <span className="text-xs text-foreground">{t('assets.uniform.lowStock')}</span>}
      {size.on_hand === 0 && <span className="sr-only">{t('assets.uniform.out')}</span>}
      {(changedSizes.includes(size.id) || catalogueChange.sizes.includes(size.id)) && <span key={`${changeSequence}-${catalogueChange.sequence}`} aria-hidden className="pointer-events-none absolute inset-0 bg-primary opacity-0 motion-safe:animate-[uniform-stock-pulse_600ms_ease-out]" />}
    </li>)}
  </ul>
  const actions = (item: UniformItemRead) => <div className="flex flex-wrap justify-end gap-1">
    {editable && <Button type="button" variant="ghost" className="min-h-11 whitespace-normal" onClick={event => openDialog('edit', event.currentTarget, item)}>{t('assets.uniform.update')}</Button>}
    {editable && item.tracking === 'holder' && <Button type="button" variant="ghost" className="min-h-11 whitespace-normal" onClick={event => onHandOut(event.currentTarget, item.id)}>{t('assets.uniform.giveSuit')}</Button>}
    {item.tracking === 'shelf' && <Button type="button" variant="ghost" className="min-h-11 whitespace-normal" onClick={event => openDialog('history', event.currentTarget, item)}>{t('assets.uniform.catalog.stockHistory')}</Button>}
  </div>
  if (!query.data && query.isPending) return <section aria-busy="true" aria-label={t('assets.uniform.bySize')} className="rounded-xl border border-border bg-surface p-4"><p role="status" className="mb-4 text-sm text-muted-foreground">{t('assets.uniform.loading')}</p>{[0, 1, 2].map(row => <Skeleton key={row} className="mb-3 h-20 w-full" />)}</section>
  if (!query.data && query.isError) return <section className="rounded-xl border border-border bg-surface p-4"><p role="alert" className="text-sm text-destructive-text">{t('assets.uniform.error')}</p><Button type="button" variant="ghost" className="min-h-11" onClick={() => { void query.refetch().then(() => document.getElementById('uniform-title')?.focus()) }}>{t('assets.uniform.retry')}</Button></section>
  return <>
    {query.isError && <section className="rounded-xl border border-border bg-surface p-4"><p role="alert" className="text-sm text-destructive-text">{t('assets.uniform.refreshError')}</p><Button type="button" variant="ghost" className="min-h-11" onClick={() => void query.refetch()}>{t('assets.uniform.retry')}</Button></section>}
    <style>{'@keyframes uniform-stock-pulse { from { opacity: .24; } to { opacity: 0; } }'}</style>
    <section aria-label={t('assets.uniform.summary')} className="border-y py-3">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 md:grid-cols-[1fr_1fr_2fr]">
        <div>
          <dt className="text-sm text-muted-foreground">{t('assets.uniform.shelf')}</dt>
          <dd className="my-0.5 text-xl font-semibold tabular-nums">{items.reduce((sum, item) => sum + item.sizes.reduce((total, size) => total + (size.archived_at ? 0 : size.on_hand), 0), 0)}</dd>
          <dd className="text-xs text-muted-foreground">{t('assets.uniform.shelfSub')}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">{t('assets.uniform.holdersK')}</dt>
          <dd className="my-0.5 text-xl font-semibold tabular-nums">{new Set(items.flatMap(item => item.holders.map(holder => holder.employee_id))).size}</dd>
          <dd className="text-xs text-muted-foreground">
            {summary.data ? t('assets.uniform.suitsIssued', { count: summary.data.suits_issued }) : !summary.isError ? t('assets.uniform.loading') : null}
            {summary.isError && <span role="alert" className="block">
              {t(summary.data ? 'assets.uniform.refreshRecordsError' : 'assets.uniform.errorPeople')}{' '}
              <button type="button" className="min-h-11 underline" onClick={() => void summary.refetch()}>{t('assets.uniform.retry')}</button>
            </span>}
          </dd>
        </div>
        <div className="col-span-full md:col-span-1">
          <dt className="text-sm text-muted-foreground">{t('assets.uniform.out')}</dt>
          <dd className="mt-1 text-sm">
            {out.length ? <ul className="flex flex-wrap gap-x-5 gap-y-1">
              {out.map(({ item, sizes }) => <li key={item.id} className="[overflow-wrap:anywhere]">
                <bdi className="font-medium">{name(item)}</bdi>{' · '}
                {sizes.map((size, index) => <Fragment key={size.id}>
                  {index > 0 && ' · '}{size.label === 'one' ? t('assets.uniform.oneSize') : <bdi dir="ltr">{size.label}</bdi>}
                </Fragment>)}
              </li>)}
            </ul> : t('assets.uniform.outNone')}
          </dd>
        </div>
      </dl>
    </section>
    <section aria-label={t('assets.uniform.bySize')} className="overflow-x-auto rounded-lg border border-border bg-surface">
      {editable && <header className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
        <h2 className="text-sm font-semibold">{t('assets.uniform.tabStock')}</h2>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="ghost" className="min-h-11" onClick={event => openDialog('add', event.currentTarget)}>{t('assets.uniform.addItem')}</Button>
          <Button type="button" variant="secondary" className="min-h-11" onClick={event => openDialog('receive', event.currentTarget)}>{t('assets.uniform.receiveStock')}</Button>
        </div>
      </header>}
      {mobile ? <div>{(['formal', 'guard', 'winter'] as const).map(group => {
        const rows = items.filter(item => item.group_key === group)
        return rows.length > 0 && <section key={group}>
          <h2 className="bg-surface-tinted px-3 py-2 text-sm font-semibold">{t(`assets.uniform.groups.${group}`)}</h2>
          {rows.map(item => <article key={item.id} className="border-t border-hairline p-3">
            <div className="flex items-center justify-between gap-2">
              {identify(item)}
              {item.tracking === 'shelf' && <div className="shrink-0 text-end">
                <span className="block text-xs text-muted-foreground">{t('assets.uniform.inStock')}</span>{balance(item)}
              </div>}
            </div>
            <div className="mt-3">{detail(item)}</div>
            {actions(item)}
          </article>)}
        </section>
      })}</div> : <table className="w-full border-collapse text-start"><thead><tr className="text-xs font-normal text-muted-foreground"><th scope="col" className="w-[28%] px-5 py-3 text-start font-normal">{t('assets.uniform.piece')}</th><th scope="col" className="px-3 py-3 text-end font-normal">{t('assets.uniform.inStock')}</th><th scope="col" className="px-5 py-3 text-start font-normal">{t('assets.uniform.bySize')}</th><th scope="col" className="px-3"><span className="sr-only">{t('assets.uniform.action')}</span></th></tr></thead>
        {(['formal', 'guard', 'winter'] as const).map(group => {
          const rows = items.filter(item => item.group_key === group)
          return rows.length > 0 && <tbody key={group}>
            <tr><th colSpan={4} scope="colgroup" className="bg-surface-tinted px-5 py-2 text-start text-sm font-semibold">{t(`assets.uniform.groups.${group}`)}</th></tr>
            {rows.map(item => <tr key={item.id} className="border-t border-hairline">
              <td className="px-5 py-2">{identify(item)}</td>
              <td className="px-3 py-2 text-end">{balance(item)}</td>
              <td className="px-5 py-2">{detail(item)}</td>
              <td className="px-3 py-2 text-end">{actions(item)}</td>
            </tr>)}
          </tbody>
        })}
      </table>}
      {items.length === 0 && <p className="p-5 text-sm text-muted-foreground">{t('assets.uniform.noItems')}</p>}
    </section>
    {dialog?.kind === 'add' && <AddItemDialog open returnFocusRef={opener} onOpenChange={open => { if (!open) setDialog(null) }} />}
    {dialog?.kind === 'edit' && dialog.item && <ItemEditorDialog open item={dialog.item} returnFocusRef={opener} onSuccess={stockSaved} onOpenChange={open => { if (!open) setDialog(null) }} />}
    {dialog?.kind === 'receive' && <ReceiveStockDialog open returnFocusRef={opener} onSuccess={stockSaved} onOpenChange={open => { if (!open) setDialog(null) }} />}
    {dialog?.kind === 'history' && dialog.item && <StockHistory open item={dialog.item} returnFocusRef={opener} onOpenChange={open => { if (!open) setDialog(null) }} />}
  </>
}
