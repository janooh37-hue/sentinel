/**
 * FormPapersSection — which company's form each document prints on while GSSG
 * moves to Protect: automatic by the employee number, or one company by hand.
 * The switch on top ends the transition: every form is Protect from then on.
 */
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { Skeleton } from '@/components/ui/skeleton'
import { api, apiErrorMessage, type FormPapersUpdate } from '@/lib/api'
import { PRINT_PAPERS, type StationeryId } from '@/lib/stationery'
import { toast } from '@/lib/toast'
import { FORM_PAPERS_KEY, useFormPapers } from '@/lib/useStationery'

import { OutlineButton, SectionCard } from './SettingsPage'

type Choice = StationeryId | ''

export function FormPapersSection(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const papers = useFormPapers()
  const templates = useQuery({ queryKey: ['templates'], queryFn: api.listTemplates, staleTime: Infinity })

  const save = useMutation({
    mutationFn: (changes: FormPapersUpdate) => api.updateFormPapers(changes),
    onSuccess: (saved) => {
      qc.setQueryData(FORM_PAPERS_KEY, saved)
      toast.success(t('settings.savedToast'))
    },
    onError: (error) => {
      toast.error(apiErrorMessage(error))
      // The server may have saved it before the answer was lost.
      void qc.invalidateQueries({ queryKey: FORM_PAPERS_KEY })
    },
  })

  // A failed refresh keeps the list that is already on screen.
  if ((papers.isError && !papers.data) || (templates.isError && !templates.data)) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl bg-surface p-5 text-sm">
        {t('settings.navigation.loadError')}
        <OutlineButton onClick={() => { void papers.refetch(); void templates.refetch() }}>{t('common.retry')}</OutlineButton>
      </div>
    )
  }
  if (!papers.data || !templates.data) return <Skeleton className="h-64 w-full rounded-2xl" />

  const { protect_only, forms = {} } = papers.data
  const names: [string, string][] = [
    ...templates.data.items.map((item): [string, string] => [item.id, i18n.language.startsWith('ar') ? item.name_ar : item.name_en]),
    // The permit letter files under General Book, so the service list leaves it out.
    ['Security Permit', t('settings.formPapers.papers.Security Permit')],
    ...PRINT_PAPERS.map((id): [string, string] => [id, t(`settings.formPapers.papers.${id}`)]),
  ]
  const ids = names.map(([id]) => id)
  const every = ids.every((id) => forms[id] === forms[ids[0]!]) ? forms[ids[0]!] ?? '' : null

  // Only what changed is sent, so this page never undoes another admin's choice.
  const choose = (targets: string[], choice: Choice) =>
    save.mutate({ forms: Object.fromEntries(targets.map((id) => [id, choice || null])) })
  const options = (
    <>
      <option value="">{t('stationery.auto')}</option>
      <option value="gssg">{t('stationery.gssg')}</option>
      <option value="protect">{t('stationery.protect')}</option>
    </>
  )

  return (
    <SectionCard title={t('settings.formPapers.title')} description={t('settings.formPapers.description')}>
      <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-[0.9em] font-medium text-foreground">
        <input
          type="checkbox"
          checked={protect_only}
          disabled={save.isPending}
          onChange={(e) => e.target.checked ? setConfirming(true) : save.mutate({ protect_only: false })}
          className="h-4 w-4 accent-primary"
        />
        {t('settings.formPapers.protectOnly')}
      </label>
      <p className="text-[0.82em] text-muted-foreground">{t('settings.formPapers.protectOnlyHint')}</p>
      {!protect_only && (
        <ul className="mt-4 divide-y divide-hairline border-t border-hairline">
          <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3">
            <label htmlFor="form-paper-all" className="text-[0.9em] font-semibold">{t('settings.formPapers.all')}</label>
            <select
              id="form-paper-all"
              className={`${NATIVE_SELECT} min-h-11 w-56 max-w-full`}
              value={every ?? 'mixed'}
              disabled={save.isPending}
              onChange={(e) => choose(ids, e.target.value as Choice)}
            >
              {every === null && <option value="mixed" disabled>{t('settings.formPapers.mixed')}</option>}
              {options}
            </select>
          </li>
          {names.map(([id, name]) => (
            <li key={id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
              <label htmlFor={`form-paper-${id}`} className="min-w-0 text-[0.9em]">{name}</label>
              <select
                id={`form-paper-${id}`}
                className={`${NATIVE_SELECT} min-h-11 w-56 max-w-full`}
                value={forms[id] ?? ''}
                disabled={save.isPending}
                onChange={(e) => choose([id], e.target.value as Choice)}
              >
                {options}
              </select>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('settings.formPapers.confirmTitle')}
        description={t('settings.formPapers.protectOnlyHint')}
        confirmLabel={t('settings.formPapers.confirm')}
        onConfirm={() => save.mutate({ protect_only: true })}
      />
    </SectionCard>
  )
}
