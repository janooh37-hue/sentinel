import type { ReactNode, SelectHTMLAttributes } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { ApiError, apiErrorMessage } from '@/lib/api'
import { cn } from '@/lib/utils'
import type { LedgerDirectoryPerson } from './directory'
import { personName } from './labels'

export function PersonLine({ person }: { person: LedgerDirectoryPerson }) {
  const { i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const position = ar ? person.position_ar ?? person.position : person.position
  return (
    <div className="min-w-0 text-start">
      <p className="break-words text-sm font-semibold"><bdi>{personName(person, ar)}</bdi></p>
      <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
        {person.employee_id && <bdi dir="ltr" className="tabular-nums">{person.employee_id}</bdi>}
        {position && <bdi>{position}</bdi>}
      </p>
    </div>
  )
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="grid min-w-0 gap-1.5 text-sm font-medium">{label}{children}</label>
}

export function OrgSelect({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn('min-h-11 w-full min-w-0 rounded-md border border-input bg-surface px-3 text-sm text-foreground disabled:opacity-60', className)}
      {...props}
    />
  )
}

export function Editor({ children, close, description, save, title, danger = false, submitLabel, ready = true, onSaved }: {
  children?: ReactNode
  close: () => void
  description: string
  save: () => Promise<void>
  title: string
  danger?: boolean
  submitLabel?: string
  ready?: boolean
  onSaved?: () => void
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const mutation = useMutation({
    mutationFn: save,
    onError: async (error) => {
      if (error instanceof ApiError && error.code === 'ORG_CHANGED') {
        await client.invalidateQueries({ queryKey: ['ld-org'] })
      }
    },
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['ld-org'] }),
        client.invalidateQueries({ queryKey: ['ld-folders'] }),
        client.invalidateQueries({ queryKey: ['book-post'] }),
      ])
      if (onSaved) onSaved()
      else close()
    },
  })
  const stale = mutation.error instanceof ApiError && mutation.error.code === 'ORG_CHANGED'
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open && !mutation.isPending) close() }}>
      <DialogContent hideClose={mutation.isPending}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => { event.preventDefault(); if (ready && !mutation.isPending && !stale) mutation.mutate() }}
        >
          <div className="overflow-y-auto px-4 py-4">
            <fieldset disabled={mutation.isPending} className="grid min-w-0 gap-4">{children}</fieldset>
            {mutation.isError && (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {apiErrorMessage(mutation.error, (code) => `ledger.org.errors.${code}`)}
              </p>
            )}
          </div>
          <div className="flex flex-wrap justify-end gap-2 border-t border-hairline p-4">
            <Button type="button" variant="ghost" onClick={close} disabled={mutation.isPending}>{t('ledger.org.cancel')}</Button>
            <Button type="submit" variant={danger ? 'destructive' : 'default'} disabled={mutation.isPending || !ready || stale}>
              {mutation.isPending ? t('ledger.org.saving') : submitLabel ?? t('ledger.org.save')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  )
}
