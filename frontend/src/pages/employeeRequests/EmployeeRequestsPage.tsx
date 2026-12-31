/**
 * Employee requests (`/employee-requests`, portal.manage): what employees sent
 * from their own page. Accepting a service opens its usual form, filled in and
 * with the papers the employee sent; accepting changed details saves them.
 */
import { useEffect, useState } from 'react'
import { Check, Copy, FileText, Send, X } from 'lucide-react'
import { skipToken, type QueryClient, type QueryKey, useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { notificationCountsOptions } from '@/hooks/useNotificationStream'
import { api, apiErrorMessage, type EmployeePageLink, type EmployeeRequest, type EmployeeRequestStatus } from '@/lib/api'
import { lostAccess } from '@/pages/employees/useScopedRead'
import { useAuth } from '@/lib/authContext'
import { bidi, ltr } from '@/lib/bidi'
import { isQuickActionAllowed } from '@/lib/dashboardLayout'
import { useKeptRead } from '@/lib/keptRead'
import { isRefusal } from '@/lib/queryFailure'
import { serviceHref } from '@/lib/quickActions'
import { toast } from '@/lib/toast'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'

type Details = Record<string, string | null | undefined>
type Prefill = Record<string, string | null | undefined>
type DeclineDraft = { declining: boolean; reason: string }
type ReadinessData = { staff: number; ready: number; cannot: string[]; id_only: string[]; code_only: string[] }
const DECLINE_DRAFT = 'employee-request-decline-draft'
const INVITE_DRAFT = 'employee-page-invite-draft'
const MAX_PAGE = 2_147_483_647
const FILTERS: (EmployeeRequestStatus | undefined)[] = ['pending', 'accepted', 'declined', undefined]

/** Session-only drafts live in memory, long enough for a visit, and leave with access. */
function keepDraftQuery(qc: QueryClient, draftKey: QueryKey): void {
  if (qc.getQueryState(draftKey)) return
  // Like direct-message drafts, this is session data, not a five-minute read cache.
  const cache = qc.getQueryCache()
  const draft = cache.build(qc, { queryKey: draftKey, queryFn: skipToken, gcTime: Infinity })
  const unsubscribe = cache.subscribe((event) => {
    if (event.type === 'removed' && event.query === draft) unsubscribe()
    if (event.type !== 'updated' || event.query.queryKey[0] !== 'my-capabilities') return
    const { data, error } = event.query.state
    if ((Array.isArray(data) && !data.includes('portal.manage')) || lostAccess(error)) {
      cache.remove(draft)
    }
  })
}

/** Access ended: remove every protected read and draft this page holds. */
function clearPageData(qc: QueryClient, activeKey: QueryKey, accountId: number | undefined): void {
  void qc.cancelQueries({ queryKey: ['employee-requests'] })
  void qc.cancelQueries({ queryKey: ['employee-page-link'] })
  void qc.cancelQueries({ queryKey: ['employee-page-readiness'] })
  qc.removeQueries({
    queryKey: ['employee-requests'],
    predicate: (cached) => cached.queryKey[1] !== activeKey[1] || cached.queryKey[2] !== activeKey[2],
  })
  const active = qc.getQueryCache().find({ queryKey: activeKey, exact: true })
  if (active) active.setState({ ...active.state, data: undefined, dataUpdatedAt: 0 })
  qc.removeQueries({ queryKey: ['employee-page-link'] })
  qc.removeQueries({ queryKey: ['employee-page-readiness'] })
  qc.removeQueries({ queryKey: [DECLINE_DRAFT, accountId] })
  qc.removeQueries({ queryKey: [INVITE_DRAFT, accountId] })
}

/** The office form that finishes each service. Answers with the form's own field names pass as they are. */
const FORMS: Record<string, { template: string; fill?: (d: Details) => Prefill }> = {
  leave: { template: 'Leave Application Form' },
  back_to_work: { template: 'Duty Resumption Form' },
  leave_permit: { template: 'Leave Permit Form' },
  letter: {
    template: 'HR Request Form',
    fill: (d) => ({ doc_selections: d['letter_type'], addressed_to: d['addressed_to'], purpose: d['message'] }),
  },
  salary_transfer: {
    template: 'Salary Transfer Request',
    // A UAE IBAN is AE, two check digits, three for the bank, then the account number.
    fill: (d) => ({ ...d, account_number: d['iban']?.slice(7) }),
  },
  salary_advance: { template: 'Salary Advance Request Form' },
  loan: {
    template: 'Loan Request Form',
    // The page asks "in how many months?"; the form prints what stands here.
    fill: (d) => {
      const months = d['loan_duration']
      return { ...d, loan_duration: months && `${months} ${months === '1' ? 'month' : 'months'}` }
    },
  },
  passport: { template: 'Passport Release Form' },
}

const errorKey = (code: string): string => `employeeRequests.errors.${code}`

/** Open that form with the answers, and with the papers in their places. */
async function formTarget(request: EmployeeRequest, ownerId: number) {
  const form = FORMS[request.kind]
  if (!form) return null
  const details = request.details as Details
  const papers = await Promise.all(
    (request.files ?? []).map(async (file) => {
      const response = await fetch(api.employeeRequestFileUrl(request.id, file.key))
      if (!response.ok) throw new Error(response.statusText)
      const blob = await response.blob()
      const name = `${file.key}.${file.is_pdf ? 'pdf' : 'jpg'}`
      return { slotKey: file.key, staged: await api.stageAttachment(new File([blob], name, { type: blob.type })) }
    }),
  )
  const answers = Object.entries(form.fill?.(details) ?? details)
  return {
    path: `${serviceHref(form.template)}?employee_id=${encodeURIComponent(request.employee_id)}`,
    // Not in the address: it would keep bank details in the browser's history.
    state: {
      fromRequest: {
        ownerId,
        values: Object.fromEntries(answers.filter(([, value]) => typeof value === 'string')),
        papers,
      },
    },
  }
}

export function EmployeeRequestsPage(): React.JSX.Element {
  const { t } = useTranslation()
  const { user } = useAuth()
  const qc = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const statusParam = searchParams.get('status')
  const status: EmployeeRequestStatus | undefined =
    statusParam === 'accepted' || statusParam === 'declined' ? statusParam
      : statusParam === 'all' ? undefined
        : 'pending'
  const pageParam = searchParams.get('page')
  const parsedPage = pageParam === null ? 1 : Number(pageParam)
  const page = Number.isSafeInteger(parsedPage) && parsedPage >= 1 && parsedPage <= MAX_PAGE ? parsedPage : 1
  const [refused, setRefused] = useState(false)
  const read = useKeptRead({
    queryKey: ['employee-requests', status ?? 'all', page],
    queryFn: () => api.listEmployeeRequests(status, page),
    refetchInterval: 30_000,
    enabled: !refused,
  })
  const linkRead = useKeptRead({
    queryKey: ['employee-page-link'],
    queryFn: () => api.getEmployeePageLink(),
    enabled: !refused,
  })
  const readinessRead = useKeptRead({
    queryKey: ['employee-page-readiness'],
    queryFn: () => api.getEmployeePageReadiness(),
    enabled: !refused,
  })
  const { query } = read
  // Any refused read means the page lost portal.manage: withhold all its protected
  // data until a fresh read proves access is back.
  if ((read.refused || linkRead.refused || readinessRead.refused) && !refused) setRefused(true)
  useEffect(() => {
    if (!refused) return
    clearPageData(qc, ['employee-requests', status ?? 'all', page], user?.id)
  }, [refused, qc, status, page, user?.id])
  const items = refused ? undefined : read.data?.items
  const rawNextPage = read.data?.next_page
  const nextPage = typeof rawNextPage === 'number' && Number.isSafeInteger(rawNextPage) && rawNextPage > page && rawNextPage <= MAX_PAGE ? rawNextPage : null
  const updateQuery = (nextStatus: EmployeeRequestStatus | undefined, nextPageValue: number) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous)
      const safePage = Number.isSafeInteger(nextPageValue) && nextPageValue >= 1 && nextPageValue <= MAX_PAGE ? nextPageValue : 1
      next.set('status', nextStatus ?? 'all')
      next.set('page', String(safePage))
      return next
    }, { replace: true })
  }
  const recover = async () => {
    const result = await query.refetch()
    if (!refused) return
    if (result.isSuccess) setRefused(false)
    else clearPageData(qc, ['employee-requests', status ?? 'all', page], user?.id)
  }
  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[1080px] flex-1 px-3 pb-12 pt-3 sm:px-6 sm:pt-6 md:px-8">
        <header className="mb-4">
          <h1 className="text-xl font-bold tracking-tight text-foreground sm:text-2xl">{t('employeeRequests.title')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('employeeRequests.subtitle')}</p>
        </header>
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <section className="min-w-0">
            <div role="group" aria-label={t('employeeRequests.filter')} className="mb-3 flex flex-wrap gap-1 rounded-md bg-surface-tinted p-1 text-sm">
              {FILTERS.map((value) => (
                <button
                  key={value ?? 'all'}
                  type="button"
                  aria-pressed={status === value}
                  onClick={() => updateQuery(value, 1)}
                  className={cn(
                    'min-h-9 rounded px-3 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11',
                    status === value ? 'bg-surface text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t(value ? `employeeRequests.status.${value}` : 'employeeRequests.all')}
                </button>
              ))}
            </div>
            {(refused || query.isError) && (
              <div role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-3 border-y py-3 text-sm text-destructive-text">
                {t('employeeRequests.error')}
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={query.isFetching || (refused && (linkRead.query.isFetching || readinessRead.query.isFetching))}
                  onClick={() => void recover()}
                >
                  {t('common.retry')}
                </Button>
              </div>
            )}
            {!refused && query.isPending ? (
              <Skeleton className="h-40 w-full rounded-xl" />
            ) : items?.length === 0 ? (
              <p className="rounded-xl border border-border bg-surface p-10 text-center text-sm text-muted-foreground">{t('employeeRequests.empty')}</p>
            ) : (
              items && (
                <ul className="divide-y divide-hairline overflow-hidden rounded-xl border border-border bg-surface">
                  {items.map((request) => <RequestRow key={`${user?.id ?? ''}:${request.id}`} request={request} />)}
                </ul>
              )
            )}
            {!refused && (page > 1 || nextPage != null) && (
              <div className="mt-3 flex justify-between gap-2">
                <Button variant="secondary" disabled={page === 1} onClick={() => updateQuery(status, page - 1)}>
                  {t('common.previous')}
                </Button>
                <Button variant="secondary" disabled={nextPage == null} onClick={() => nextPage && updateQuery(status, nextPage)}>
                  {t('common.next')}
                </Button>
              </div>
            )}
          </section>
          <aside className="space-y-5">
            {!refused && (
              <>
                <PageLink key={user?.id ?? ''} data={linkRead.data} />
                <Readiness data={readinessRead.data} />
              </>
            )}
          </aside>
        </div>
      </div>
    </div>
  )
}

function RequestRow({ request }: { request: EmployeeRequest }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { user } = useAuth()
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const draftKey = [DECLINE_DRAFT, user?.id, request.id] as const
  const heldDraft = qc.getQueryData<DeclineDraft>(draftKey)
  const [declining, setDeclining] = useState(heldDraft?.declining ?? false)
  const [reason, setReason] = useState(heldDraft?.reason ?? '')
  const [confirmedPhone, setConfirmedPhone] = useState<string | null | undefined>(undefined)
  const isAr = i18n.language.startsWith('ar')
  const d = request.details as Details
  const phone = request.call_mobile ?? null
  if (confirmedPhone !== undefined && confirmedPhone !== phone) setConfirmedPhone(undefined)
  const identified = confirmedPhone === phone
  const said = request.details?.['lacks']
  const lacks = Array.isArray(said) ? said.map(String) : []
  const field = request.kind === 'profile' ? (d['field'] ?? '') : ''
  const form = FORMS[request.kind]
  const hasForm = form && isQuickActionAllowed(form.template, has)
  const employeeName = (isAr && request.employee_name_ar) || request.employee_name_en
  const isPhone = request.kind === 'sign_in'
  const saves = request.kind === 'profile' || request.kind === 'salary_transfer'
  const mayAccept = !saves || has('employees.edit')

  const day = (value: string | null | undefined, withTime = false): string => {
    if (!value) return ''
    const dateOnly = value.length === 10
    const text = new Intl.DateTimeFormat(isAr ? 'ar' : 'en', {
      dateStyle: 'medium',
      ...(withTime && !dateOnly ? { timeStyle: 'short' } : {}),
      numberingSystem: 'latn',
      timeZone: dateOnly ? 'UTC' : 'Asia/Dubai',
    }).format(new Date(dateOnly ? `${value}T12:00:00Z` : value))
    return bidi(text)
  }
  const holdDraft = (next: DeclineDraft) => {
    if (!next.declining && !next.reason) {
      qc.removeQueries({ queryKey: draftKey, exact: true })
      return
    }
    keepDraftQuery(qc, draftKey)
    qc.setQueryData(draftKey, next)
  }
  const discardDraft = () => {
    setDeclining(false)
    setReason('')
    qc.removeQueries({ queryKey: draftKey, exact: true })
  }
  const settled = () => {
    void qc.invalidateQueries({ queryKey: ['employee-requests'] })
    void qc.invalidateQueries({ queryKey: ['today'] })
    if (isPhone) void qc.invalidateQueries({ queryKey: notificationCountsOptions.queryKey })
  }
  const openForm = useMutation({
    mutationFn: async () => user ? formTarget(request, user.id) : null,
    onSuccess: (target) => {
      if (target) navigate(target.path, { state: target.state })
    },
    // The request stays accepted, and its row under "Accepted" opens the form again.
    onError: () => toast.error(t('employeeRequests.formFailed')),
  })
  const accept = useMutation({
    mutationFn: () => api.acceptEmployeeRequest(request.id, identified),
    onSuccess: () => {
      discardDraft()
      if (saves) {
        void qc.invalidateQueries({ queryKey: ['employees'] })
        void qc.invalidateQueries({ queryKey: ['employee', request.employee_id] })
        void qc.invalidateQueries({ queryKey: ['employee-detail', request.employee_id] })
        void qc.invalidateQueries({ queryKey: ['employee-page-readiness'] })
      }
      toast.success(t(saves ? 'employeeRequests.saved' : 'employeeRequests.accepted'))
      if (hasForm) openForm.mutate()
    },
    // Accept can fail for a missing file or edit permission. Only a refused
    // request read also takes away the operator's ability to decline.
    onError: (error) => toast.error(apiErrorMessage(error, errorKey)),
    onSettled: settled,
  })
  const decline = useMutation({
    mutationFn: () => api.declineEmployeeRequest(request.id, reason.trim()),
    onSuccess: () => {
      discardDraft()
      toast.success(t('employeeRequests.declined'))
    },
    onError: (error) => {
      if (lostAccess(error)) discardDraft()
      toast.error(apiErrorMessage(error, errorKey))
    },
    onSettled: settled,
  })
  const busy = accept.isPending || decline.isPending || openForm.isPending

  const money = (value: string | null | undefined) =>
    t('employeeRequests.money', { amount: Number(value).toLocaleString('en') })
  const details: Record<string, () => (string | null | undefined)[]> = {
    leave: () => [
      t(`employeeRequests.leaveTypes.${d['leave_type'] ?? 'Others'}`, { defaultValue: d['leave_type'] ?? '' }),
      t('employeeRequests.dates', { start: day(d['start_date']), end: day(d['end_date']) }),
    ],
    back_to_work: () => [day(d['resumption_date']), d['delay_reason'] && bidi(d['delay_reason'])],
    leave_permit: () => [
      t('employeeRequests.hours', { count: Number(d['duration_hours']) }),
      bidi(d['leave_reason'] ?? ''),
    ],
    letter: () => [
      t(`employeeRequests.letters.${d['letter_type'] ?? ''}`, { defaultValue: d['letter_type'] ?? '' }),
      d['addressed_to'] && t('employeeRequests.addressedTo', { name: bidi(d['addressed_to']) }),
    ],
    salary_transfer: () => [bidi(d['bank_name'] ?? ''), d['branch'] && bidi(d['branch']), ltr(d['iban'] ?? '')],
    salary_advance: () => [money(d['requested_amount']), bidi(d['advance_purpose'] ?? '')],
    loan: () => [
      money(d['loan_amount']),
      t('employeeRequests.months', { count: Number(d['loan_duration']) }),
      bidi(d['loan_purpose'] ?? ''),
    ],
    passport: () => [
      bidi(d['reason'] ?? ''),
      d['return_date'] && t('employeeRequests.returns', { date: day(d['return_date']) }),
    ],
    sign_in: () => [d['device'] && ltr(d['device'])],
    profile: () => [
      d['value'] || d['number'] ? ltr(d['value'] ?? d['number'] ?? '') : null,
      d['expiry_date'] && t('employeeRequests.expires', { date: day(d['expiry_date']) }),
    ],
  }
  const title =
    request.kind === 'profile'
      ? t(`employeeRequests.field.${field}`)
      : t(`employeeRequests.kind.${request.kind}`, { defaultValue: request.kind })
  const what = (details[request.kind]?.() ?? []).filter((part): part is string => !!part)
  const warning =
    request.kind === 'salary_transfer'
      ? 'ibanWarning'
      : field === 'mobile'
        ? 'mobileWarning'
        : field === 'photo'
          ? 'portraitWarning'
          : field
            ? d['number']
              ? 'numberWarning'
              : 'photoWarning'
            : null

  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-3 p-4">
      <div className="min-w-0 flex-1 basis-64 text-sm">
        <p className="font-semibold">
          {has('employees.view') ? (
            <Link to={`/employees/${encodeURIComponent(request.employee_id)}`} className="underline-offset-4 hover:underline">
              {employeeName}
            </Link>
          ) : <span>{employeeName}</span>}{' '}
          <bdi dir="ltr" className="ms-1 font-mono text-xs font-normal text-muted-foreground">{request.employee_id}</bdi>
        </p>
        <p className="mt-0.5 [overflow-wrap:anywhere]">
          <span className="font-medium">{title}</span>
          {what.length > 0 && ` · ${what.join(' · ')}`}
        </p>
        {d['message'] && <p className="mt-0.5 text-muted-foreground [overflow-wrap:anywhere]" dir="auto">{d['message']}</p>}
        <p className="mt-0.5 text-xs text-muted-foreground">
          {day(request.created_at, true)}
          {request.status !== 'pending' && ` · ${t(`employeeRequests.status.${request.status}`)}`}
          {request.handled_by_name && ` · ${bidi(request.handled_by_name)}`}
        </p>
        {request.decline_reason && (
          <p className="mt-1 text-destructive-text">{t('employeeRequests.declinedWhy', { reason: bidi(request.decline_reason) })}</p>
        )}
        {(request.files ?? []).length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-3">
            {request.current_photo_version && (
              <li className="w-36">
                <img
                  src={`${api.employeePhotoUrl(request.employee_id)}?v=${request.current_photo_version}`}
                  alt=""
                  className="h-24 w-full rounded-lg border border-border bg-surface-tinted object-contain"
                />
                <span className="mt-1 block text-xs text-muted-foreground">{t('employeeRequests.photoNow')}</span>
              </li>
            )}
            {(request.files ?? []).map((file) => {
              const name = t(`employeeRequests.papers.${file.key}`, { defaultValue: file.key })
              const url = api.employeeRequestFileUrl(request.id, file.key)
              return (
                <li key={file.key}>
                  <a
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={t('employeeRequests.fileOpen', { name })}
                    className="block w-36 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {file.is_pdf ? (
                      <span className="flex h-24 flex-col items-center justify-center gap-1 rounded-lg border border-border bg-surface-tinted text-xs text-muted-foreground">
                        <FileText className="size-7" strokeWidth={1.5} aria-hidden />
                        PDF
                      </span>
                    ) : (
                      <img src={url} alt="" className="h-24 w-full rounded-lg border border-border bg-surface-tinted object-contain" />
                    )}
                    <span className="mt-1 block text-xs text-primary-text underline-offset-4 hover:underline">{name}</span>
                  </a>
                </li>
              )
            })}
          </ul>
        )}
        {lacks.map((key) => (
          <p key={key} className="mt-2 rounded-md bg-warning-soft px-2 py-1.5 text-xs">
            {t('employeeRequests.lacks', { name: t(`employeeRequests.papers.${key}`, { defaultValue: key }) })}
          </p>
        ))}
        {request.status === 'pending' && mayAccept && warning && (
          <p className="mt-2 rounded-md bg-warning-soft px-2 py-1.5 text-xs">{t(`employeeRequests.${warning}`)}</p>
        )}
        {request.status === 'pending' && isPhone && (
          <div className="mt-2 space-y-2">
            <p className="rounded-md bg-warning-soft px-2 py-1.5">
              {t('employeeRequests.phoneMatch')}{' '}
              <bdi dir="ltr" className="font-mono text-base font-bold">{d['match']}</bdi>
              <span className="mt-0.5 block text-xs">{t('employeeRequests.phoneWarning')}</span>
            </p>
            {request.call_mobile && (
              <p>
                {t('employeeRequests.callNumber')}{' '}
                <a href={`tel:${request.call_mobile}`} dir="ltr" className="font-mono font-semibold text-primary-text underline underline-offset-4">
                  {request.call_mobile}
                </a>
              </p>
            )}
          </div>
        )}
        {request.status === 'pending' && mayAccept && request.needs_identity && (
          <div className="mt-2 space-y-2">
            {request.call_mobile ? (
              <p>
                {t('employeeRequests.callNumber')}{' '}
                <a href={`tel:${request.call_mobile}`} dir="ltr" className="font-mono font-semibold text-primary-text underline underline-offset-4">
                  {request.call_mobile}
                </a>
              </p>
            ) : (
              <p>{t('employeeRequests.seeInPerson')}</p>
            )}
            <label className="flex cursor-pointer items-start gap-2">
              <input type="checkbox" checked={identified} onChange={(event) => setConfirmedPhone(event.target.checked ? phone : undefined)} className="mt-1 size-4 shrink-0 accent-primary" />
              {t(request.call_mobile ? 'employeeRequests.called' : 'employeeRequests.seen')}
            </label>
          </div>
        )}
        {request.status === 'pending' && declining && (
          <form
            className="mt-3 flex flex-wrap gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              if (reason.trim() && !busy) decline.mutate()
            }}
          >
            <Input
              autoFocus
              dir="auto"
              maxLength={500}
              className="min-w-0 flex-1 basis-52"
              aria-label={t('employeeRequests.reason')}
              placeholder={t('employeeRequests.reason')}
              value={reason}
              onChange={(event) => {
                const next = event.target.value
                setReason(next)
                holdDraft({ declining, reason: next })
              }}
            />
            <Button type="submit" variant="destructive" disabled={!reason.trim() || busy}>{t('employeeRequests.declineConfirm')}</Button>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setDeclining(false)
                holdDraft({ declining: false, reason })
              }}
            >
              {t('common.cancel')}
            </Button>
          </form>
        )}
      </div>
      {request.status === 'pending' && !declining && (
        <div className="flex flex-wrap items-center gap-2">
          {mayAccept && (
            <Button size="sm" disabled={busy || (request.needs_identity && !identified)} onClick={() => accept.mutate()}>
              <Check className="size-4" aria-hidden />
              {t(isPhone ? 'employeeRequests.acceptPhone' : hasForm ? 'employeeRequests.acceptOpen' : saves ? 'employeeRequests.acceptSave' : form ? 'employeeRequests.accept' : 'employeeRequests.acceptDone')}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setDeclining(true)
              holdDraft({ declining: true, reason })
            }}
          >
            <X className="size-4" aria-hidden />
            {t('employeeRequests.decline')}
          </Button>
        </div>
      )}
      {request.status === 'accepted' && hasForm && (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => openForm.mutate()}>
          <FileText className="size-4" aria-hidden />
          {t('employeeRequests.openForm')}
        </Button>
      )}
    </li>
  )
}

function PageLink({ data }: { data?: EmployeePageLink }): React.JSX.Element | null {
  const { t } = useTranslation()
  const url = data?.url
  return (
    <section className="space-y-3 rounded-xl border border-border bg-surface p-4 text-sm">
      <h2 className="font-semibold">{t('employeeRequests.linkTitle')}</h2>
      <p className="text-muted-foreground">{t('employeeRequests.linkBody')}</p>
      {data && !url && <p className="text-warning">{t('employeeRequests.noAddress')}</p>}
      {url && (
        <>
          <p dir="ltr" className="select-all break-all rounded-md bg-surface-tinted px-2 py-1.5 font-mono text-xs">{url}</p>
          <Button
            variant="secondary"
            size="sm"
            onClick={() =>
              void navigator.clipboard.writeText(url ?? '').then(
                () => toast.success(t('employeeRequests.copied')),
                (error: unknown) => toast.error(apiErrorMessage(error, errorKey)),
              )
            }
          >
            <Copy className="size-4" aria-hidden />
            {t('employeeRequests.copy')}
          </Button>
          {data?.can_send ? <SendLinkForm /> : <p className="text-warning">{t('employeeRequests.noSend')}</p>}
        </>
      )}
    </section>
  )
}

function SendLinkForm(): React.JSX.Element {
  const { t } = useTranslation()
  const { user } = useAuth()
  const qc = useQueryClient()
  const draftKey = [INVITE_DRAFT, user?.id] as const
  const [number, setNumber] = useState(() => qc.getQueryData<string>(draftKey) ?? '')
  const changeNumber = (next: string) => {
    setNumber(next)
    if (!next) {
      qc.removeQueries({ queryKey: draftKey, exact: true })
      return
    }
    keepDraftQuery(qc, draftKey)
    qc.setQueryData(draftKey, next)
  }
  const send = useMutation({
    mutationFn: (employeeNumber: string) => api.sendEmployeePageLink(employeeNumber),
    onSuccess: (_result, employeeNumber) => {
      // Compare with the shared draft, not this mount's state: a newer recipient
      // may have been typed after the page remounted while this send was in flight.
      const current = qc.getQueryData<string>(draftKey)
      if (current === undefined || current.trim() === employeeNumber) {
        setNumber((shown) => (shown.trim() === employeeNumber ? '' : shown))
        qc.removeQueries({ queryKey: draftKey, exact: true })
      }
      toast.success(t('employeeRequests.sent'))
    },
    onError: (error) => {
      if (isRefusal(error)) {
        setNumber('')
        qc.removeQueries({ queryKey: draftKey, exact: true })
      }
      toast.error(apiErrorMessage(error, errorKey))
    },
  })
  return (
    <form
      className="space-y-2 border-t border-hairline pt-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (number.trim() && !send.isPending) send.mutate(number.trim())
      }}
    >
      <label className="block text-xs text-muted-foreground">
        {t('employeeRequests.sendTo')}
        <Input dir="ltr" className="mt-1" placeholder="G9004" value={number} onChange={(event) => changeNumber(event.target.value)} />
      </label>
      <Button type="submit" size="sm" disabled={!number.trim() || send.isPending}>
        <Send className="size-4" aria-hidden />
        {t('employeeRequests.send')}
      </Button>
    </form>
  )
}

/** How each person can sign in, so the office can complete their records before sharing the link. */
function Readiness({ data }: { data?: ReadinessData }): React.JSX.Element | null {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const canEdit = has('employees.edit') && has('employees.view')
  if (!data) return null
  const { staff, ready, cannot, id_only, code_only } = data
  const groups = [
    ['cannot', cannot],
    ['idOnly', id_only],
    ['codeOnly', code_only],
  ] as const
  return (
    <section className="space-y-3 rounded-xl border border-border bg-surface p-4 text-sm">
      <h2 className="font-semibold">{t('employeeRequests.readyTitle')}</h2>
      <p>{t('employeeRequests.readyCount', { ready, staff })}</p>
      {groups.map(([key, ids]) =>
        ids.length === 0 ? null : (
          <details key={key}>
            <summary className="cursor-pointer font-medium">{t(`employeeRequests.${key}`, { count: ids.length })}</summary>
            <p className="mt-1 text-xs text-muted-foreground">{t(`employeeRequests.${key}Hint`)}</p>
            <p className="mt-2 flex max-h-48 flex-wrap gap-x-3 gap-y-1 overflow-y-auto">
              {ids.map((id) => canEdit ? (
                <Link key={id} to={`/employees/${encodeURIComponent(id)}/edit`} dir="ltr" className="font-mono text-xs text-primary-text underline-offset-4 hover:underline">
                  {id}
                </Link>
              ) : <bdi key={id} dir="ltr" className="font-mono text-xs">{id}</bdi>)}
            </p>
          </details>
        ),
      )}
    </section>
  )
}
