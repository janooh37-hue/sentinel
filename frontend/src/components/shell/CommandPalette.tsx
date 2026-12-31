/**
 * Find or do — the command palette behind Ctrl+K / Cmd+K and the phone search
 * button. Results come from one permission-aware server endpoint; stale
 * requests are cancelled as the query changes.
 */

import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { Command } from 'cmdk'
import { CornerDownLeft, FileText, Search, UserRound } from 'lucide-react'

import { api, type PaletteAction, type PaletteResult } from '@/lib/api'
import { bidi } from '@/lib/bidi'
import { pickEmployeeName } from '@/lib/employeeName'
import { accessGuard } from '@/lib/lostAccess'
import { cn } from '@/lib/utils'
import { DialogContent, DialogDescription, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'

const EMPTY: PaletteResult = { people: [], records: [], pages: [], actions: [] }

function withParams(path: string, params?: Record<string, string>): string {
  if (!params || Object.keys(params).length === 0) return path
  return `${path}?${new URLSearchParams(params).toString()}`
}

export function CommandPalette({ onClose }: { onClose: () => void }): React.JSX.Element {
  const qc = useQueryClient()
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const navigating = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const [q, setQ] = useState('')
  const [answer, setAnswer] = useState<PaletteResult | null>(null)
  const results = answer ?? EMPTY
  const actions = results.actions ?? []
  const people = results.people ?? []
  const personActions = people.flatMap((person) => person.actions ?? [])
  const records = results.records ?? []
  const pages = results.pages ?? []
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)

  const changeQuery = (next: string): void => {
    if (next === q) return
    setQ(next)
    setAnswer(null)
    setError(false)
  }

  useEffect(() => {
    const controller = new AbortController()
    const denied = accessGuard(qc)
    const timer = window.setTimeout(
      () => {
        api
          .searchPalette(q.trim(), controller.signal)
          .then((data) => {
            if (!controller.signal.aborted) setAnswer(data)
          })
          .catch((err: unknown) => {
            if (controller.signal.aborted) return
            if (denied(err)) setAnswer(null)
            setError(true)
          })
      },
      q.trim() ? 160 : 0,
    )
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [q, attempt, qc])

  const actionLabel = (action: PaletteAction): string => {
    const label = t(`palette.actions.${action.key}`)
    if (!action.for_name_en) return label
    return `${label} · ${bidi(pickEmployeeName({ name_en: action.for_name_en, name_ar: action.for_name_ar }, i18n.language))}`
  }

  const go = (path: string): void => {
    if (!answer) return
    navigating.current = true
    onClose()
    navigate(path)
  }

  return (
    <DialogRoot open onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent
        hideClose
        className="max-w-xl overflow-hidden p-0"
        onCloseAutoFocus={(event) => {
          // Escape returns to the opener. A chosen destination owns its own focus.
          if (navigating.current) event.preventDefault()
        }}
      >
        <DialogTitle className="sr-only">{t('palette.title')}</DialogTitle>
        <DialogDescription className="sr-only">{t('palette.description')}</DialogDescription>
        <Command shouldFilter={false} label={t('palette.title')} className="flex flex-col overflow-hidden">
          <div className="flex items-center gap-3 border-b border-border px-4">
            <Search className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            <Command.Input
              ref={input}
              maxLength={128}
              value={q}
              onValueChange={changeQuery}
              placeholder={t('palette.placeholder')}
              className="h-12 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
            />
            <Kbd className="hidden sm:inline-flex">Ctrl K</Kbd>
          </div>
          <Command.List label={t('palette.title')} className="h-[min(22rem,60dvh)] overflow-y-auto p-2">
            {!answer && !error && (
              <div role="status" className="px-3 py-3 text-sm text-muted-foreground">
                {t('common.loading')}
              </div>
            )}
            {error && (
              <div role="alert" className="flex items-center justify-between gap-2 px-3 py-3 text-sm text-destructive-text">
                {t('palette.error')}
                <button
                  type="button"
                  onKeyDown={(event) => {
                    // cmdk handles Enter as a selection, even on a native button.
                    if (event.key === 'Enter') event.stopPropagation()
                  }}
                  onClick={() => {
                    input.current?.focus()
                    setError(false)
                    setAttempt((n) => n + 1)
                  }}
                  className="min-h-9 rounded-md border border-border px-2 text-xs font-medium text-foreground hover:bg-surface-tinted"
                >
                  {t('common.retry')}
                </button>
              </div>
            )}
            {answer && (
              <Command.Empty className="px-3 py-6 text-center text-sm text-muted-foreground">
                {t('palette.empty')}
              </Command.Empty>
            )}

            {actions.length > 0 && (
              <Command.Group
                heading={t('palette.groups.actions')}
                className="mb-1 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                {actions.map((action) => (
                  <Item
                    key={`${action.key}-${action.params?.employee_id ?? ''}`}
                    value={`action-${action.key}-${action.params?.employee_id ?? ''}`}
                    label={actionLabel(action)}
                    hint={action.params?.employee_id}
                    icon={<CornerDownLeft className="size-4 rtl:-scale-x-100" aria-hidden />}
                    onSelect={() => go(withParams(action.path, action.params))}
                  />
                ))}
              </Command.Group>
            )}

            {people.length > 0 && (
              <Command.Group
                heading={t('palette.groups.people')}
                className="mb-1 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                {people.map((person) => (
                  <Item
                    key={`person-${person.id}`}
                    value={`person-${person.id}`}
                    label={pickEmployeeName(person, i18n.language)}
                    hint={person.id}
                    icon={<UserRound className="size-4" aria-hidden />}
                    onSelect={() => go(person.path)}
                  />
                ))}
              </Command.Group>
            )}

            {personActions.length > 0 && (
              <Command.Group
                heading={t('palette.groups.actions')}
                className="mb-1 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                {personActions.map((action) => (
                  <Item
                    key={`${action.key}-${action.params?.employee_id ?? ''}`}
                    value={`action-${action.key}-${action.params?.employee_id ?? ''}`}
                    label={actionLabel(action)}
                    hint={action.params?.employee_id}
                    icon={<CornerDownLeft className="size-4 rtl:-scale-x-100" aria-hidden />}
                    onSelect={() => go(withParams(action.path, action.params))}
                  />
                ))}
              </Command.Group>
            )}

            {records.length > 0 && (
              <Command.Group
                heading={t('palette.groups.records')}
                className="mb-1 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                {records.map((record) => (
                  <Item
                    key={`record-${record.id}`}
                    value={`record-${record.id}`}
                    label={record.subject || record.ref}
                    hint={record.ref}
                    icon={<FileText className="size-4" aria-hidden />}
                    onSelect={() => go(record.path)}
                  />
                ))}
              </Command.Group>
            )}

            {pages.length > 0 && (
              <Command.Group
                heading={t('palette.groups.pages')}
                className="mb-1 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                {pages.map((page) => (
                  <Item
                    key={`page-${page.key}`}
                    value={`page-${page.key}`}
                    label={t(`palette.pages.${page.key}`)}
                    icon={<CornerDownLeft className="size-4 rtl:-scale-x-100" aria-hidden />}
                    onSelect={() => go(page.path)}
                  />
                ))}
              </Command.Group>
            )}
          </Command.List>
        </Command>
      </DialogContent>
    </DialogRoot>
  )
}

function Item({
  value,
  label,
  hint,
  icon,
  onSelect,
}: {
  value: string
  label: string
  hint?: string
  icon: React.ReactNode
  onSelect: () => void
}): React.JSX.Element {
  return (
    <Command.Item
      value={value}
      onSelect={onSelect}
      className={cn(
        'flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-3 text-sm text-foreground',
        'data-[selected=true]:bg-primary-soft data-[selected=true]:text-primary-on-soft',
      )}
    >
      <span className="shrink-0 text-current opacity-70">{icon}</span>
      <span className="flex min-w-0 flex-1">
        <span dir="auto" className="min-w-0 truncate">{label}</span>
      </span>
      {hint && <bdi className="shrink-0 text-xs text-muted-foreground">{hint}</bdi>}
    </Command.Item>
  )
}
