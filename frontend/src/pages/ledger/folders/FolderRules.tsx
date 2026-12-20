import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleAlert, Filter, Plus, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { bidi } from '@/lib/bidi'
import { useAuth } from '@/lib/authContext'
import { toast } from '@/lib/toast'
import { toastFolderError } from '../useBookFolders'
import { FOLDERS, folderApi, folderSelect, folderTree, invalidateFolderData } from './folderApi'
import type { FolderCondition, FolderKind, FolderNode, FolderRule, RuleWrite } from './folderApi'

type Workspace = { department: string | null; label?: string; folders: FolderNode[] }
type Screen = { type: 'list' } | { type: 'edit'; rule?: FolderRule } | { type: 'preview' | 'delete'; rule: FolderRule }
const LIST: Screen = { type: 'list' }
const FIELDS = [
  'sender', 'recipient', 'department', 'designation', 'subject', 'keywords', 'record_type', 'reference',
  'confidentiality', 'priority', 'has_attachment', 'status',
] as const satisfies readonly FolderCondition['field'][]
const VALUES: Partial<Record<FolderCondition['field'], readonly string[]>> = {
  confidentiality: ['general', 'personal', 'secret', 'directed'],
  priority: ['normal', 'high'],
  has_attachment: ['yes', 'no'],
}
const RULE_STATES: Record<FolderKind, readonly string[]> = {
  record: ['unsent', 'sent', 'confirmed', 'none', 'pending', 'approved', 'rejected', 'returned', 'voided', 'completed', 'archived'],
  post: ['released', 'recalled', 'unassigned', 'assigned', 'in_progress', 'completed', 'archived'],
}
const emptyCondition = (): FolderCondition => ({ field: 'subject', value: '' })

function toggle<T>(items: T[], item: T): T[] {
  return items.includes(item) ? items.filter((value) => value !== item) : [...items, item]
}

export function FolderRules({ kind, workspaces }: { kind: FolderKind; workspaces: Workspace[] }): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const { user } = useAuth()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [screen, setScreen] = useState<Screen>(LIST)
  const [busy, setBusy] = useState(false)
  const rules = useQuery({
    queryKey: ['ld-folders', kind, 'rules', user?.id],
    queryFn: ({ signal }) => folderApi.rules(kind, signal),
    enabled: user != null,
    refetchInterval: 30_000,
  })
  const items = rules.data ?? []
  const unread = items.filter((rule) => rule.notice_unread).length
  const canCreate = workspaces.some((workspace) => workspace.folders.length > 0)
  const ack = useMutation({
    mutationFn: ({ id, at }: { id: number; at: string }) => folderApi.seeNotice(kind, id, at),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['ld-folders', kind, 'rules'] }),
    onError: (error) => toastFolderError(t, error, `${FOLDERS}.saveError`),
  })
  const remove = useMutation({
    mutationFn: (id: number) => folderApi.deleteRule(kind, id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['ld-folders', kind, 'rules'] })
      setScreen(LIST)
      toast.success(t(`${FOLDERS}.ruleDeleted`))
    },
    onError: (error) => toastFolderError(t, error, `${FOLDERS}.deleteError`),
  })
  if (kind === 'post' && workspaces.length === 0 && !items.length) return null
  const returnToList = (): void => setScreen(LIST)
  const onOpenChange = (value: boolean): void => {
    if (busy || remove.isPending) return
    setOpen(value)
    if (!value) returnToList()
  }
  const title = screen.type === 'edit' ? (screen.rule ? 'editRule' : 'newRule')
    : screen.type === 'preview' ? 'previewRule' : screen.type === 'delete' ? 'deleteRule' : 'rules'
  return <DialogRoot open={open} onOpenChange={onOpenChange}>
    <DialogTrigger asChild>
      <button type="button" className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-start text-xs font-medium text-rail-text hover:bg-rail-2 pointer-coarse:min-h-11">
        <Filter className="h-4 w-4 shrink-0" aria-hidden />{t(`${FOLDERS}.rules`)}
        {unread > 0 && <span className="ms-auto flex items-center gap-1 text-rail-text" role="status"><CircleAlert className="h-3.5 w-3.5" aria-hidden /><span className="tabular-nums">{unread}</span><span className="sr-only">{t(`${FOLDERS}.newRuleNotices`, { count: unread })}</span></span>}
      </button>
    </DialogTrigger>
    <DialogContent dir={i18n.dir()} className="max-w-xl">
      <DialogHeader className="pe-14">
        <DialogTitle>{t(`${FOLDERS}.${title}`)}</DialogTitle>
        <DialogDescription>{screen.type === 'preview' || screen.type === 'delete'
          ? <bdi>{screen.rule.name}</bdi> : t(`${FOLDERS}.rulesHint`)}</DialogDescription>
      </DialogHeader>
      {screen.type === 'edit' ? <RuleEditor key={screen.rule?.id ?? 'new'} kind={kind} rule={screen.rule} workspaces={workspaces} back={returnToList} setBusy={setBusy} />
        : screen.type === 'preview' ? <RulePreviewPane kind={kind} rule={screen.rule} back={returnToList} setBusy={setBusy} />
          : screen.type === 'delete' ? <>
            <p className="p-4 text-sm">{t(`${FOLDERS}.deleteRuleHint`)}</p>
            <footer className="flex justify-end gap-2 border-t border-hairline p-3">
              <Button variant="outline" onClick={returnToList} disabled={remove.isPending}>{t('common.cancel')}</Button>
              <Button variant="destructive" onClick={() => remove.mutate(screen.rule.id)} disabled={remove.isPending}>{t(`${FOLDERS}.deleteRule`)}</Button>
            </footer>
          </> : <>
            <div className="min-h-0 overflow-y-auto p-4">
              {rules.isPending ? <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>
                : rules.isError ? <div role="alert" className="space-y-2 text-sm text-destructive">
                  <p>{t(`${FOLDERS}.rulesLoadError`)}</p><Button size="sm" variant="outline" onClick={() => void rules.refetch()}>{t('ledger.booksDesk.retry')}</Button>
                </div> : !items.length ? <p className="text-sm text-muted-foreground">{t(`${FOLDERS}.${canCreate ? 'noRules' : 'needFolderForRules'}`)}</p> :
                  <ul className="divide-y divide-hairline">
                    {items.map((rule) => <li className="space-y-2 py-3 first:pt-0" key={rule.id}>
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <p className="min-w-0 break-words text-sm font-semibold"><bdi>{rule.name}</bdi></p>
                        <span className="text-xs text-muted-foreground">{t(`${FOLDERS}.${rule.enabled ? 'enabled' : 'paused'}`)}</span>
                      </div>
                      {rule.department && <p className="text-xs text-muted-foreground"><bdi>{workspaces.find((workspace) => workspace.department === rule.department)?.label ?? rule.department}</bdi></p>}
                      {rule.invalidated_at && <div className="flex flex-wrap items-center justify-between gap-2 rounded bg-surface-tinted px-2.5 py-2 text-xs">
                        <span className="inline-flex items-start gap-1.5"><CircleAlert className="h-4 w-4 shrink-0" aria-hidden />{t(`${FOLDERS}.ruleDestinationDeleted`)}</span>
                        {rule.notice_unread && <Button variant="ghost" size="sm" disabled={ack.isPending} onClick={() => { if (rule.invalidated_at) ack.mutate({ id: rule.id, at: rule.invalidated_at }) }}>{t(`${FOLDERS}.acknowledge`)}</Button>}
                      </div>}
                      <div className="flex flex-wrap items-center gap-1">
                        {rule.can_edit && <Button size="sm" variant="ghost" className="pointer-coarse:min-h-11" onClick={() => setScreen({ type: 'edit', rule })}>{t(`${FOLDERS}.editRule`)}</Button>}
                        {rule.can_edit && rule.folder_ids.length > 0 && !rule.invalidated_at && <Button size="sm" variant="ghost" className="pointer-coarse:min-h-11" onClick={() => setScreen({ type: 'preview', rule })}>{t(`${FOLDERS}.previewRule`)}</Button>}
                        <Button size="sm" variant="ghost" className="pointer-coarse:min-h-11" onClick={() => setScreen({ type: 'delete', rule })}>{t(`${FOLDERS}.deleteRule`)}</Button>
                      </div>
                    </li>)}
                  </ul>}
            </div>
            {canCreate && <footer className="flex justify-end border-t border-hairline p-3"><Button onClick={() => setScreen({ type: 'edit' })}><Plus className="h-4 w-4" aria-hidden />{t(`${FOLDERS}.newRule`)}</Button></footer>}
          </>}
    </DialogContent>
  </DialogRoot>
}

function RuleEditor({ kind, rule, workspaces, back, setBusy }: {
  kind: FolderKind
  rule?: FolderRule
  workspaces: Workspace[]
  back: () => void
  setBusy: (busy: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const available = workspaces.filter((workspace) => workspace.folders.length > 0)
  const [draft, setDraft] = useState<RuleWrite>(() => ({
    name: rule?.name ?? '', department: rule?.department ?? available[0]?.department ?? null,
    enabled: rule?.enabled ?? true, mode: rule?.mode ?? 'all', conditions: rule?.conditions ?? [emptyCondition()], folder_ids: rule?.folder_ids ?? [],
  }))
  const current = available.find((workspace) => workspace.department === draft.department)
  const destinations = folderTree(current?.folders ?? [])
  const selected = draft.folder_ids.filter((id) => destinations.some(({ folder }) => folder.id === id))
  const valid = draft.name.trim() && selected.length > 0 && selected.length <= 20 && draft.conditions.every((condition) => condition.value.trim())
  const save = useMutation({
    mutationFn: () => folderApi.saveRule(kind, rule?.id ?? null, { ...draft, name: draft.name.trim(), folder_ids: selected }),
    onMutate: () => setBusy(true),
    onSettled: () => setBusy(false),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['ld-folders', kind, 'rules'] })
      toast.success(t(`${FOLDERS}.ruleSaved`))
      back()
    },
    onError: (error) => toastFolderError(t, error, `${FOLDERS}.saveError`),
  })
  const updateCondition = (index: number, condition: FolderCondition): void => {
    setDraft((previous) => ({ ...previous, conditions: previous.conditions.map((entry, n) => n === index ? condition : entry) }))
  }
  return <form className="flex min-h-0 flex-col" onSubmit={(event) => { event.preventDefault(); if (valid && !save.isPending) save.mutate() }}>
    <fieldset className="min-h-0 space-y-4 overflow-y-auto p-4" disabled={save.isPending}>
      <label className="block space-y-1.5 text-sm font-medium">
        <span>{t(`${FOLDERS}.ruleName`)}</span>
        <Input autoFocus dir="auto" value={draft.name} maxLength={80} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      </label>
      {kind === 'post' && <label className="block space-y-1.5 text-sm font-medium">
        <span>{t(`${FOLDERS}.department`)}</span>
        <select className={folderSelect} value={draft.department ?? ''} onChange={(event) => setDraft({ ...draft, department: event.target.value, folder_ids: [] })}>
          {!current && <option value={draft.department ?? ''}>{draft.department ?? t(`${FOLDERS}.chooseDepartment`)}</option>}
          {available.map(({ department, label }) => <option key={department} value={department ?? ''}>{label ?? department}</option>)}
        </select>
      </label>}
      <label className="block space-y-1.5 text-sm font-medium">
        <span>{t(`${FOLDERS}.match`)}</span>
        <select className={folderSelect} value={draft.mode ?? 'all'} onChange={(event) => setDraft({ ...draft, mode: event.target.value === 'any' ? 'any' : 'all' })}>
          <option value="all">{t(`${FOLDERS}.matchAll`)}</option><option value="any">{t(`${FOLDERS}.matchAny`)}</option>
        </select>
      </label>
      <div className="space-y-2" aria-label={t(`${FOLDERS}.conditions`)} role="group">
        {draft.conditions.map((condition, index) => {
          const values = condition.field === 'status' ? RULE_STATES[kind] : VALUES[condition.field]
          const labels = { count: index + 1 }
          return <div key={index} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 rounded-md border border-hairline p-2 sm:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)_auto]">
            <select className={folderSelect} aria-label={t(`${FOLDERS}.conditionField`, labels)} value={condition.field} onChange={(event) => updateCondition(index, { field: event.target.value as FolderCondition['field'], value: '' })}>
              {FIELDS.map((field) => <option key={field} value={field}>{t(`${FOLDERS}.field.${field}`)}</option>)}
            </select>
            {values ? <select className={`${folderSelect} col-start-1 row-start-2 sm:col-start-2 sm:row-start-1`} aria-label={t(`${FOLDERS}.conditionValue`, labels)} value={condition.value} onChange={(event) => updateCondition(index, { ...condition, value: event.target.value })}>
              <option value="">{t(`${FOLDERS}.chooseValue`)}</option>
              {values.map((value) => <option key={value} value={value}>{t(`${FOLDERS}.value.${value}`)}</option>)}
            </select> : <Input dir="auto" className="col-start-1 row-start-2 min-w-0 sm:col-start-2 sm:row-start-1" aria-label={t(`${FOLDERS}.conditionValue`, labels)} value={condition.value} maxLength={256} onChange={(event) => updateCondition(index, { ...condition, value: event.target.value })} />}
            {draft.conditions.length > 1 && <Button type="button" size="icon" variant="ghost" className="col-start-2 row-start-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 sm:col-start-3" aria-label={t(`${FOLDERS}.removeCondition`, labels)} onClick={() => setDraft({ ...draft, conditions: draft.conditions.filter((_entry, n) => index !== n) })}><Trash2 className="h-4 w-4" aria-hidden /></Button>}
          </div>
        })}
        <Button type="button" size="sm" variant="outline" className="pointer-coarse:min-h-11" disabled={draft.conditions.length >= 12} onClick={() => setDraft({ ...draft, conditions: [...draft.conditions, emptyCondition()] })}><Plus className="h-4 w-4" aria-hidden />{t(`${FOLDERS}.addCondition`)}</Button>
      </div>
      <fieldset>
        <legend className="mb-2 text-sm font-medium">{t(`${FOLDERS}.ruleDestinations`)}</legend>
        {destinations.length === 0 ? <p className="text-sm text-muted-foreground">{t(`${FOLDERS}.noDestinations`)}</p> :
          <ul className="max-h-44 divide-y divide-hairline overflow-y-auto rounded-md border border-hairline">
            {destinations.map(({ folder, path }) => <li key={folder.id}>
              <label className="flex min-h-10 cursor-pointer items-center gap-2 px-3 text-sm pointer-coarse:min-h-11">
                <input type="checkbox" className="h-4 w-4 shrink-0 accent-primary" checked={selected.includes(folder.id)} disabled={selected.length >= 20 && !selected.includes(folder.id)} onChange={() => setDraft({ ...draft, folder_ids: toggle(selected, folder.id) })} />
                <span className="min-w-0 break-words">{path.map((name) => bidi(name)).join(' / ')}</span>
              </label>
            </li>)}
          </ul>}
      </fieldset>
      <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm pointer-coarse:min-h-11">
        <input type="checkbox" className="h-4 w-4 accent-primary" checked={draft.enabled ?? true} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />{t(`${FOLDERS}.automatic`)}
      </label>
    </fieldset>
    <footer className="flex justify-end gap-2 border-t border-hairline p-3">
      <Button type="button" variant="outline" disabled={save.isPending} onClick={back}>{t('common.cancel')}</Button>
      <Button type="submit" disabled={!valid || save.isPending}>{t('common.save')}</Button>
    </footer>
  </form>
}

function RulePreviewPane({ kind, rule, back, setBusy }: {
  kind: FolderKind; rule: FolderRule; back: () => void; setBusy: (busy: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { user } = useAuth()
  const qc = useQueryClient()
  const preview = useQuery({
    queryKey: ['ld-folders', kind, 'preview', user?.id, rule.id],
    queryFn: ({ signal }) => folderApi.previewRule(kind, rule.id, signal),
    gcTime: 0,
  })
  const apply = useMutation({
    mutationFn: (token: string) => folderApi.applyRule(kind, rule.id, token),
    onMutate: () => setBusy(true),
    onSettled: () => setBusy(false),
    onSuccess: ({ added }) => {
      invalidateFolderData(qc, kind)
      toast.success(t(`${FOLDERS}.ruleApplied`, { count: added }))
      back()
    },
    onError: (error) => {
      toastFolderError(t, error, `${FOLDERS}.saveError`)
      void preview.refetch()
    },
  })
  return <>
    <div className="min-h-0 overflow-y-auto p-4">
      {preview.isPending || preview.isFetching ? <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>
        : preview.isError ? <div role="alert" className="space-y-2 text-sm text-destructive">
          <p>{t(`${FOLDERS}.previewError`)}</p><Button size="sm" variant="outline" onClick={() => void preview.refetch()}>{t('ledger.booksDesk.retry')}</Button>
        </div> : <>
          <p role="status" className="text-sm">{t(`${FOLDERS}.matches`, { count: preview.data.count })} · {t(`${FOLDERS}.additions`, { count: preview.data.additions })}</p>
          {preview.data.sample.length > 0 && <ul className="mt-3 divide-y divide-hairline rounded-md border border-hairline">
            {preview.data.sample.map((item, index) => <li key={`${item.reference ?? ''}-${index}`} className="space-y-1 px-3 py-2 text-sm">
              {item.reference && <bdi className="block text-xs tabular-nums text-muted-foreground">{item.reference}</bdi>}
              <bdi className="block break-words">{item.subject || t(`${FOLDERS}.noSubject`)}</bdi>
            </li>)}
          </ul>}
          {preview.data.count > preview.data.sample.length && <p className="mt-2 text-xs text-muted-foreground">{t(`${FOLDERS}.sample`, { count: preview.data.sample.length })}</p>}
        </>}
    </div>
    <footer className="flex flex-wrap justify-end gap-2 border-t border-hairline p-3">
      <Button variant="outline" disabled={apply.isPending} onClick={back}>{t('common.cancel')}</Button>
      <Button disabled={preview.isFetching || !preview.data?.additions || apply.isPending} onClick={() => { if (preview.data) apply.mutate(preview.data.token) }}>{t(`${FOLDERS}.applyRule`)}</Button>
    </footer>
  </>
}
