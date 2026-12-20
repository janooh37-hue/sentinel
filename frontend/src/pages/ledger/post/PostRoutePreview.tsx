import { Fragment, useId, type ReactNode } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import { Route } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { isArabic } from '@/lib/language'
import { cn } from '@/lib/utils'
import { departmentLabel, type LedgerDirectory } from '../org/directory'
import { PostReaderPerson } from './PostReaderFields'
import type { PostDetail, PostPerson } from './postApi'
import { postFlowError, type PostRoutePreview as RoutePreviewData } from './postFlowApi'

export type RouteDirectory = LedgerDirectory

export function PostAudience({ people, departments, directory, language }: {
  people: PostPerson[]
  departments: string[]
  directory?: RouteDirectory
  language: string
}): React.JSX.Element {
  const comma = isArabic(language) ? '، ' : ', '
  return (
    <>
      {departments.map((department, index) => (
        <Fragment key={department}>
          {index > 0 ? comma : null}
          <bdi className="wrap-anywhere">{departmentLabel(directory, department, language)}</bdi>
        </Fragment>
      ))}
      {people.map((person, index) => (
        <Fragment key={person.id}>
          {index > 0 || departments.length > 0 ? comma : null}
          <PostReaderPerson person={person} language={language} />
        </Fragment>
      ))}
    </>
  )
}

export function PostRouteRail({ sender, steps, people, departments, directory, post }: {
  sender: ReactNode
  steps: (PostPerson | null)[]
  people: PostPerson[]
  departments: string[]
  directory?: RouteDirectory
  post?: PostDetail
}): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.route' })
  const language = i18n.language
  const holder = post?.routing?.holder
  const pending = post?.state === 'review'
  const currentStep = pending ? steps.findIndex((step) => step === null ? holder === null : step.id === holder?.id) : -1
  return (
    <ol className="grid gap-2 @[34rem]:grid-cols-[repeat(auto-fit,minmax(9rem,1fr))]">
      <RouteStop title={sender} label={t('originator')} />
      {steps.map((person, index) => {
        const current = index === currentStep
        return (
          <RouteStop
            key={`${person?.id ?? 'vacancy'}:${index}`}
            title={person ? <PostReaderPerson person={person} language={language} /> : t('administration')}
            label={t(current ? 'current' : person ? 'checkpoint' : 'vacancy')}
            current={current}
          />
        )
      })}
      {(people.length > 0 || departments.length > 0) && (
        <RouteStop
          title={<PostAudience people={people} departments={departments} directory={directory} language={language} />}
          label={t(post?.state === 'released' ? 'delivered' : 'destination')}
        />
      )}
    </ol>
  )
}

function RouteStop({ title, label, current = false }: {
  title: ReactNode
  label: string
  current?: boolean
}): React.JSX.Element {
  return (
    <li
      aria-current={current ? 'step' : undefined}
      className={cn('min-w-0 border-t-2 pt-1.5 leading-snug', current ? 'border-primary' : 'border-border')}
    >
      <p className="text-sm font-semibold wrap-anywhere">{title}</p>
      <p className={cn('mt-0.5 text-xs', current ? 'font-medium text-primary-text' : 'text-muted-foreground')}>{label}</p>
    </li>
  )
}

export function PostRoutePreview({ route, sender, directory, people, departments, enabled }: {
  route: UseQueryResult<RoutePreviewData>
  sender: ReactNode
  directory: RouteDirectory
  people: PostPerson[]
  departments: string[]
  enabled: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.route' })
  const title = useId()
  if (!enabled) return null
  return (
    <section aria-labelledby={title} className="@container border-b border-hairline pb-3">
      <h3 id={title} className="mb-2 flex items-center gap-2 text-sm font-semibold">
        <Route className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        {t('preview')}
      </h3>
      {route.isError ? (
        <div className="flex flex-wrap items-center gap-x-3">
          <p role="alert" className="text-sm text-destructive-text wrap-anywhere">{postFlowError(route.error)}</p>
          <Button variant="ghost" type="button" size="sm" className="min-h-11" onClick={() => { void route.refetch() }}>
            {t('retry')}
          </Button>
        </div>
      ) : route.data ? (
        <PostRouteRail sender={sender} steps={route.data.steps} people={people} departments={departments} directory={directory} />
      ) : (
        <p role="status" className="text-sm text-muted-foreground">{t('loading')}</p>
      )}
    </section>
  )
}
