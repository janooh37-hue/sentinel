/** Training (دورات): every course, newest first, and those waiting for a certificate. */
import { useQuery } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight, GraduationCap, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { ServiceArtwork } from '@/components/ui/service-artwork'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { pickEmployeeName } from '@/lib/employeeName'
import { normalize } from '@/lib/recipientMatch'
import { accessLost, courseName, trainingErrorMessage, TRAINING_MANAGE_CAP, TRAINING_PATH, trainingHref, trainingListQuery, type TrainingListItem } from '@/lib/training'
import { useSearchParam, useUrlOverlay } from '@/lib/urlState'
import { useCapabilities } from '@/lib/useCapabilities'
import { normalizeDigits } from '@/lib/utils'

import { CourseDialog } from './CourseDialog'
import { courseState, useCourseDates } from './trainingFormat'

/** أحمد finds احمد, مصطفى finds مصطفي, and ٩٠٠١ finds 9001. Digits first: normalize drops the Arabic ones. */
const searchText = (text: string): string => normalize(normalizeDigits(text)).replaceAll('ى', 'ي')

function CourseRow({ item }: { item: TrainingListItem }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const format = useCourseDates()
  const kind = t(`training.kind.${item.kind}`)
  const title = item.name ? courseName(t, item.name) : kind
  const state = courseState(item)
  const person = item.employees.length === 1
    ? pickEmployeeName(item.employees[0], i18n.language)
    : t('training.people', { count: item.employees.length })
  return (
    <Link
      to={trainingHref(item)}
      className="flex min-h-16 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
    >
      <span className="min-w-0 flex-1 basis-56">
        <span className="block truncate text-sm font-semibold"><bdi>{title}</bdi></span>
        <span className="mt-0.5 block text-xs text-muted-foreground">
          {title !== kind && <>{kind} · </>}<bdi>{person}</bdi>
        </span>
      </span>
      <span className="text-sm text-muted-foreground md:w-56">{format.range(item.start_date, item.end_date)}</span>
      <span className={`text-sm md:w-44 md:text-end ${item.waiting_count ? 'text-warning' : state === 'running' ? 'font-medium text-success' : 'text-muted-foreground'}`}>
        {item.waiting_count ? t('training.waitingCount', { count: item.waiting_count }) : t(`training.state.${state}`)}
      </span>
    </Link>
  )
}

export function TrainingPage(): React.JSX.Element {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { has } = useCapabilities()
  const canManage = has(TRAINING_MANAGE_CAP)
  const [view, setView] = useSearchParam('view', { fallback: 'all' })
  const [search, setSearch] = useSearchParam('q')
  const [params] = useSearchParams()
  const overlay = useUrlOverlay('action', ['employee_id'])
  const query = useQuery(trainingListQuery)

  const all = accessLost(query.error) ? [] : query.data ?? []
  const waiting = all.filter((item) => item.waiting_count > 0)
  const needle = searchText(search.trim())
  const rows = (view === 'waiting' ? waiting : all).filter((item) => !needle || [
    item.name, item.name && courseName(t, item.name), t(`training.kind.${item.kind}`),
    ...item.employees.flatMap((person) => [person.employee_id, person.name_en, person.name_ar]),
  ].some((text) => text && searchText(text).includes(needle)))

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[1100px] flex-1 px-3 pb-10 pt-4 sm:px-6 md:px-8 md:pt-6">
        <Link to="/services" className="mb-2 inline-flex items-center gap-1.5 text-sm font-medium text-primary-text hover:underline pointer-coarse:min-h-11">
          <ChevronLeft className="size-3.5 rtl:hidden" aria-hidden /><ChevronRight className="hidden size-3.5 rtl:block" aria-hidden />
          {t('application.servicesTitle')}
        </Link>
        <header className="mb-4 flex flex-wrap items-center gap-3">
          <span aria-hidden className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-surface ring-1 ring-hairline">
            <ServiceArtwork artwork="national-service" size="gallery" />
          </span>
          <h1 className="min-w-0 flex-1 text-[1.4em] font-bold leading-snug">{t('training.title')}</h1>
          {canManage && (
            <Button onClick={() => overlay.open('new')}><Plus className="size-4" aria-hidden />{t('training.new')}</Button>
          )}
        </header>

        <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
          <Tabs value={view} onValueChange={setView}>
            <TabsList>
              <TabsTrigger value="all">{t('training.all')}</TabsTrigger>
              <TabsTrigger value="waiting">
                {t('training.waiting')}
                {waiting.length > 0 && <span className="ms-1.5 rounded-md bg-warning-soft px-1.5 py-0.5 text-xs font-semibold tabular-nums text-warning">{waiting.length}</span>}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <Input type="search" value={search} onChange={(event) => setSearch(event.target.value || null)} aria-label={t('training.search')} placeholder={t('training.search')} className="sm:w-64" />
        </div>

        <div className="overflow-hidden rounded-lg border border-hairline bg-surface">
          {query.isPending ? (
            <p role="status" className="py-12 text-center text-sm text-muted-foreground">{t('common.loading')}</p>
          ) : query.isError && (!query.data || accessLost(query.error)) ? (
            <EmptyState icon={GraduationCap} message={trainingErrorMessage(query.error)} actionLabel={t('common.retry')} onAction={() => void query.refetch()} />
          ) : rows.length === 0 ? (
            <EmptyState icon={GraduationCap} message={t(needle ? 'common.noResults' : view === 'waiting' ? 'training.noneWaiting' : 'training.empty')} />
          ) : (
            <ul className="divide-y divide-hairline">
              {rows.map((item) => <li key={item.course_id ?? `leave-${item.leave_id}`}><CourseRow item={item} /></li>)}
            </ul>
          )}
        </div>
      </div>
      {canManage && overlay.value === 'new' && (
        <CourseDialog
          employeeId={params.get('employee_id')}
          onClose={overlay.close}
          onCreated={(courseId) => void navigate(`${TRAINING_PATH}/${courseId}`, { replace: true })}
        />
      )}
    </div>
  )
}
