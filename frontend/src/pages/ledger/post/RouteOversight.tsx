import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { apiErrorMessage } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { BOOKS_LEDGER_CAP } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { departmentLabel, ROUTING_ADMIN_CAP, useLedgerDirectory } from '../org/directory'
import { PostReader } from './PostReader'
import { PostReaderPerson, PostReaderTime } from './PostReaderFields'
import { postApi, type PostDetail } from './postApi'
import { postFlowApi, type PostFlowException } from './postFlowApi'
import { RouteDecisionDialog } from './RouteDecisionDialog'

export function RouteOversight(): React.JSX.Element | null {
  const { has } = useCapabilities()
  const { user } = useAuth()
  if (!user || !has(BOOKS_LEDGER_CAP) || !has(ROUTING_ADMIN_CAP)) return null
  return <Oversight key={user.id} userId={user.id} />
}

function Oversight({ userId }: { userId: number }): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.oversight' })
  const qc = useQueryClient()
  const directory = useLedgerDirectory()
  const [tab, setTab] = useState<'exceptions' | 'audit'>('exceptions')
  const [opened, setOpened] = useState<PostDetail | null>(null)
  const [decision, setDecision] = useState<{
    entry: PostFlowException
    action: 'reassign' | 'emergency_recall'
  } | null>(null)
  const decisionFrom = useRef<HTMLButtonElement>(null)
  const exceptions = useQuery({
    queryKey: ['book-post', 'exceptions', userId],
    queryFn: ({ signal }) => postFlowApi.exceptions(signal),
    enabled: tab === 'exceptions',
    retry: false,
  })
  const audit = useQuery({
    queryKey: ['book-post', 'restricted-audit', userId],
    queryFn: ({ signal }) => postFlowApi.audit(signal),
    enabled: tab === 'audit',
    retry: false,
  })
  const open = useMutation({ mutationFn: postApi.open, onSuccess: setOpened })
  const refresh = useMutation({ mutationFn: postApi.detail, onSuccess: (detail) => {
    setOpened((current) => current?.id === detail.id ? detail : current)
  } })
  const currentException = exceptions.data?.find((entry) => entry.id === decision?.entry.id)
  function refreshLists() {
    void qc.invalidateQueries({ queryKey: ['book-post'] })
  }

  if (opened) {
    return (
      <div className="flex min-h-[22rem] max-h-[76dvh] flex-col overflow-hidden rounded-md border border-border">
        {refresh.isError ? (
          <div className="space-y-2 p-4">
            <p role="alert" className="text-sm text-destructive-text">{apiErrorMessage(refresh.error)}</p>
            <Button type="button" variant="ghost" onClick={() => { refresh.reset(); setOpened(null) }}>{t('back')}</Button>
          </div>
        ) : (
          <PostReader
            post={opened}
            canSend={false}
            onClose={() => setOpened(null)}
            onChange={() => {
              refreshLists()
              refresh.mutate(opened.id)
            }}
          />
        )}
      </div>
    )
  }

  return (
    <section className="min-w-0 border-y border-hairline py-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{t('title')}</h2>
        <div className="flex flex-wrap gap-1" role="group" aria-label={t('views')}>
          <Button type="button" variant={tab === 'exceptions' ? 'secondary' : 'ghost'} className="min-h-11" aria-pressed={tab === 'exceptions'} onClick={() => setTab('exceptions')}>{t('exceptions')}</Button>
          <Button type="button" variant={tab === 'audit' ? 'secondary' : 'ghost'} className="min-h-11" aria-pressed={tab === 'audit'} onClick={() => setTab('audit')}>{t('audit')}</Button>
        </div>
      </header>
      <p className="mt-1 text-sm text-muted-foreground">{t(tab === 'exceptions' ? 'exceptionHelp' : 'auditHelp')}</p>
      {tab === 'exceptions' && (
        <>
          {exceptions.isPending && <p role="status" className="mt-3 text-sm text-muted-foreground">{t('loading')}</p>}
          {exceptions.isError && <OversightError error={exceptions.error} retry={() => { void exceptions.refetch() }} />}
          {open.isError && <p role="alert" className="mt-3 text-sm text-destructive-text">{apiErrorMessage(open.error)}</p>}
          {exceptions.data?.length === 0 && !exceptions.isError && <p className="mt-3 text-sm text-muted-foreground">{t('noExceptions')}</p>}
          {!exceptions.isError && exceptions.data && exceptions.data.length > 0 && (
            <ul className="mt-2 divide-y divide-hairline">
              {exceptions.data.map((entry) => (
                <li key={entry.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5 text-sm">
                  <div className="min-w-0">
                    <bdi dir="ltr" className="font-mono font-semibold tabular-nums">{entry.ref}</bdi>
                    <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                      {entry.department && <bdi className="wrap-anywhere">{departmentLabel(directory.data, entry.department, i18n.language)}</bdi>}
                      <PostReaderTime at={entry.updated_at} />
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {entry.can_review && (
                      <Button type="button" size="sm" variant="outline" className="min-h-11" disabled={open.isPending} onClick={() => open.mutate(entry.id)}>
                        {t('openReview')}
                      </Button>
                    )}
                    {entry.can_reassign && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11"
                        disabled={directory.data === undefined || open.isPending}
                        onClick={(event) => {
                          decisionFrom.current = event.currentTarget
                          setDecision({ entry, action: 'reassign' })
                        }}
                      >
                        {t('reassign')}
                      </Button>
                    )}
                    {entry.can_emergency_recall && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 text-destructive-text"
                        disabled={open.isPending}
                        onClick={(event) => {
                          decisionFrom.current = event.currentTarget
                          setDecision({ entry, action: 'emergency_recall' })
                        }}
                      >
                        {t('emergencyRecall')}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {directory.isError && !directory.data && <OversightError error={directory.error} retry={() => { void directory.refetch() }} />}
        </>
      )}
      {tab === 'audit' && (
        <>
          {audit.isPending && <p role="status" className="mt-3 text-sm text-muted-foreground">{t('loading')}</p>}
          {audit.isError && <OversightError error={audit.error} retry={() => { void audit.refetch() }} />}
          {audit.data?.length === 0 && !audit.isError && <p className="mt-3 text-sm text-muted-foreground">{t('noAudit')}</p>}
          {!audit.isError && audit.data && audit.data.length > 0 && (
            <ol className="mt-2 divide-y divide-hairline">
              {audit.data.map((entry, index) => (
                <li key={`${entry.post_id}:${entry.at}:${entry.recipient.id}:${index}`} className="grid gap-1 py-2.5 text-sm sm:grid-cols-[minmax(0,1fr)_auto]">
                  <div className="min-w-0">
                    <p className="font-medium">
                      <PostReaderPerson person={entry.actor} language={i18n.language} />{' · '}{t('to')}{' '}
                      <PostReaderPerson person={entry.recipient} language={i18n.language} />
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      <bdi dir="ltr" className="font-mono tabular-nums">{entry.record_ref}</bdi>{' · '}
                      {t(`outcome.${entry.outcome}`)}
                    </p>
                  </div>
                  <span className="text-xs text-muted-foreground"><PostReaderTime at={entry.at} /></span>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
      {decision && currentException && tab === 'exceptions' &&
        (decision.action === 'reassign' ? currentException.can_reassign : currentException.can_emergency_recall) && (
          <RouteDecisionDialog
            id={decision.entry.id}
            action={decision.action}
            revision={decision.entry.revision}
            currentRevision={currentException.revision}
            people={directory.data?.people}
            returnFocusRef={decisionFrom}
            onClose={() => setDecision(null)}
            onChange={refreshLists}
          />
        )}
    </section>
  )
}

function OversightError({ error, retry }: { error: unknown; retry: () => void }) {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.route' })
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-2">
      <p role="alert" className="text-sm text-destructive-text">{apiErrorMessage(error)}</p>
      <Button type="button" variant="ghost" onClick={retry}>{t('retry')}</Button>
    </div>
  )
}
