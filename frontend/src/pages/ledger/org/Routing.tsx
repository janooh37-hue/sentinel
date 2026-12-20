import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { apiErrorMessage } from '@/lib/api'
import { orgApi, type AdminData, type Designation, type OrgLevel } from './adminApi'
import { departmentName, designationName, LEVELS, personName, personOption } from './labels'
import { Editor, Field, OrgSelect, PersonLine } from './OrgFields'

export function Routing({ data }: { data: AdminData }) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [designation, setDesignation] = useState<Designation | 'new' | null>(null)
  const [report, setReport] = useState<number | null>(null)
  const [search, setSearch] = useState('')
  const people = new Map(data.people.map((person) => [person.id, person]))
  const reports = new Map(data.reporting.map((row) => [row.user_id, row]))
  const reporter = report != null ? people.get(report) : undefined
  const query = search.trim().toLocaleLowerCase()
  const visible = query ? data.people.filter((person) => [person.name, person.name_ar, person.employee_id, person.position, person.position_ar].some((value) => value?.toLocaleLowerCase().includes(query))) : data.people

  return (
    <div className="space-y-7">
      <RoutingPreview data={data} />
      <section aria-labelledby="org-designations" className="border-t border-hairline pt-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 id="org-designations" className="font-semibold">{t('ledger.org.designations')}</h3>
            <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t('ledger.org.designationsHelp')}</p>
          </div>
          <Button type="button" variant="outline" onClick={() => setDesignation('new')}>
            <Plus aria-hidden className="size-4" />{t('ledger.org.addDesignation')}
          </Button>
        </div>
        {data.designations.length ? (
          <ul className="mt-4 divide-y divide-hairline border-y border-hairline">
            {data.designations.map((item) => {
              const holder = item.primary_user_id == null ? undefined : people.get(item.primary_user_id)
              return (
                <li key={item.name} className="grid min-w-0 items-center gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                  <div className="min-w-0">
                    <p className="break-words text-sm font-medium"><bdi>{designationName(item, ar)}</bdi></p>
                    <p className="text-xs text-muted-foreground">{t(`ledger.org.levels.${item.level}`)}</p>
                  </div>
                  <div className="min-w-0 text-sm text-muted-foreground">
                    {item.requires_review && <p>{t('ledger.org.mandatoryDestination')}</p>}
                    {holder && <p className="break-words"><bdi>{personName(holder, ar)}</bdi></p>}
                    {item.review_via.length > 0 && <p>{t('ledger.org.optionalCount', { total: item.review_via.length })}</p>}
                  </div>
                  <Button type="button" variant="outline" size="sm" className="justify-self-start sm:justify-self-end" aria-label={t('ledger.org.editDesignationFor', { name: designationName(item, ar) })} onClick={() => setDesignation(item)}>{t('ledger.org.edit')}</Button>
                </li>
              )
            })}
          </ul>
        ) : <p className="mt-3 text-sm text-muted-foreground">{t('ledger.org.noDesignations')}</p>}
      </section>

      <section aria-labelledby="org-reporting" className="border-t border-hairline pt-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 id="org-reporting" className="font-semibold">{t('ledger.org.reporting')}</h3>
            <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t('ledger.org.reportingHelp')}</p>
          </div>
          {data.people.length > 0 && (
            <Field label={t('ledger.org.employeeSearch')}>
              <Input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
            </Field>
          )}
        </div>
        {visible.length > 0 ? (
          <ul className="mt-4 max-h-[28rem] divide-y divide-hairline overflow-y-auto border-y border-hairline">
            {visible.map((person) => {
              const row = reports.get(person.id)
              const supervisor = row?.effective_supervisor_id == null ? undefined : people.get(row.effective_supervisor_id)
              return (
                <li key={person.id} className="grid min-w-0 items-center gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                  <PersonLine person={person} />
                  <div className="min-w-0 break-words text-sm text-muted-foreground">
                    <p>{supervisor ? <bdi>{personName(supervisor, ar)}</bdi> : t('ledger.org.noSupervisor')}</p>
                    {row?.supervisor_id != null && <p className="text-xs">{t('ledger.org.ledgerOverride')}</p>}
                  </div>
                  <Button type="button" variant="outline" size="sm" className="justify-self-start sm:justify-self-end" aria-label={t('ledger.org.editReportingFor', { name: personName(person, ar) })} onClick={() => setReport(person.id)}>{t('ledger.org.edit')}</Button>
                </li>
              )
            })}
          </ul>
        ) : <p className="mt-3 text-sm text-muted-foreground">{t('ledger.org.noPeople')}</p>}
      </section>

      {designation && <DesignationEditor data={data} designation={designation === 'new' ? undefined : designation} close={() => setDesignation(null)} />}
      {reporter && <ReportingEditor data={data} userId={reporter.id} description={personName(reporter, ar)} close={() => setReport(null)} />}
    </div>
  )
}

function RoutingPreview({ data }: { data: AdminData }) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [department, setDepartment] = useState('')
  const [sender, setSender] = useState('')
  const [destination, setDestination] = useState('')
  const preview = useMutation({ mutationFn: orgApi.preview })
  const available = data.departments.filter((item) => item.active && item.members.length > 0)
  const senders = data.people.filter((person) => person.departments.includes(department))
  const candidates = data.people.filter((person) => person.id !== Number(sender))
  const people = new Map(data.people.map((person) => [person.id, person]))
  const stages = preview.data?.reviewer_ids
  return (
    <section aria-labelledby="org-route-preview" className="space-y-4">
      <div>
        <h3 id="org-route-preview" className="font-semibold">{t('ledger.org.routePreview')}</h3>
        <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t('ledger.org.routePreviewHelp')}</p>
      </div>
      {available.length > 0 ? (
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); preview.mutate({ department, sender_id: Number(sender), recipient_ids: [Number(destination)] }) }}>
          <fieldset disabled={preview.isPending} className="grid min-w-0 gap-3 sm:grid-cols-3">
            <Field label={t('ledger.org.department')}>
              <OrgSelect required value={department} onChange={(event) => { setDepartment(event.target.value); setSender(''); setDestination(''); preview.reset() }}>
                <option value="">{t('ledger.org.chooseDepartment')}</option>
                {available.map((item) => <option key={item.key} value={item.key}>{departmentName(item, ar)}</option>)}
              </OrgSelect>
            </Field>
            <Field label={t('ledger.org.sender')}>
              <OrgSelect required value={sender} disabled={!department} onChange={(event) => { setSender(event.target.value); setDestination(''); preview.reset() }}>
                <option value="">{t('ledger.org.chooseEmployee')}</option>
                {senders.map((person) => <option key={person.id} value={person.id}>{personOption(person, ar)}</option>)}
              </OrgSelect>
            </Field>
            <Field label={t('ledger.org.destination')}>
              <OrgSelect required value={destination} disabled={!sender} onChange={(event) => { setDestination(event.target.value); preview.reset() }}>
                <option value="">{t('ledger.org.chooseEmployee')}</option>
                {candidates.map((person) => <option key={person.id} value={person.id}>{personOption(person, ar)}</option>)}
              </OrgSelect>
            </Field>
          </fieldset>
          <Button type="submit" variant="outline" disabled={preview.isPending || !department || !sender || !destination}>
            {t(preview.isPending ? 'ledger.org.loading' : 'ledger.org.showRoute')}
          </Button>
        </form>
      ) : <p className="text-sm text-muted-foreground">{t('ledger.org.previewUnavailable')}</p>}
      {preview.isError && <p role="alert" className="text-sm text-destructive">{apiErrorMessage(preview.error, (code) => `ledger.org.errors.${code}`)}</p>}
      {stages && (
        <div aria-live="polite" className="border-y border-hairline bg-surface-tinted px-4 py-3">
          {stages.length === 0 && <p className="mb-2 text-sm text-muted-foreground">{t('ledger.org.noReviewRoute')}</p>}
          <ol className="flex flex-wrap gap-x-5 gap-y-3" aria-label={t('ledger.org.routePreview')}>
            {[Number(sender), ...stages, Number(destination)].map((id, index) => {
              const person = id == null ? undefined : people.get(id)
              const kind = index === 0 ? 'sender' : index === stages.length + 1 ? 'destination' : 'checkpoint'
              return (
                <li key={`${id}-${index}`} className="min-w-0 border-t border-hairline pt-2 text-sm">
                  <p className="text-xs text-muted-foreground">{t(`ledger.org.${kind}`)}</p>
                  <p className="break-words font-medium">{person ? <bdi>{personName(person, ar)}</bdi> : t('ledger.org.adminFallback')}</p>
                </li>
              )
            })}
          </ol>
        </div>
      )}
    </section>
  )
}

function DesignationEditor({ data, designation, close }: { data: AdminData; designation?: Designation; close: () => void }) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [name, setName] = useState(designation?.name ?? '')
  const [arabic, setArabic] = useState(designation?.name_ar ?? '')
  const [level, setLevel] = useState<OrgLevel>(designation?.level ?? 'employee')
  const [primary, setPrimary] = useState(designation?.primary_user_id?.toString() ?? '')
  const [mandatory, setMandatory] = useState(designation?.requires_review ?? false)
  const [via, setVia] = useState(new Set(designation?.review_via ?? []))
  const available = data.designations.filter((item) => item.name !== name && item.level !== 'employee' && LEVELS.indexOf(item.level) < LEVELS.indexOf(level))
  const holders = data.people.filter((person) => (person.position ?? 'Employee') === name)
  return (
    <Editor
      title={t(designation ? 'ledger.org.editDesignation' : 'ledger.org.addDesignation')}
      description={t('ledger.org.designationsHelp')}
      close={close} ready={Boolean(name.trim() && (designation || arabic.trim()))}
      save={() => orgApi.designation({ name, name_ar: arabic.trim() || null, level, primary_user_id: primary ? Number(primary) : null, requires_review: mandatory, review_via: available.filter((item) => via.has(item.name)).map((item) => item.name), create: !designation })}
    >
      <Field label={t('ledger.org.englishName')}><Input dir="ltr" required disabled={Boolean(designation)} maxLength={128} value={name} onChange={(event) => setName(event.target.value)} /></Field>
      <Field label={t('ledger.org.arabicName')}><Input dir="rtl" required={!designation} maxLength={128} value={arabic} onChange={(event) => setArabic(event.target.value)} /></Field>
      <Field label={t('ledger.org.level')}>
        <OrgSelect value={level} onChange={(event) => {
          const value = LEVELS.find((item) => item === event.target.value)
          if (value) { setLevel(value); if (value === 'employee') setPrimary('') }
        }}>
          {LEVELS.map((item) => <option key={item} value={item}>{t(`ledger.org.levels.${item}`)}</option>)}
        </OrgSelect>
      </Field>
      {level !== 'employee' && (
        <Field label={t('ledger.org.primaryHolder')}>
          <OrgSelect value={primary} onChange={(event) => setPrimary(event.target.value)}>
            <option value="">{t('ledger.org.noNamedReviewer')}</option>
            {primary && !holders.some((person) => person.id === Number(primary)) && <option value={primary}>{t('ledger.org.reviewerUnavailable')}</option>}
            {holders.map((person) => <option key={person.id} value={person.id}>{personOption(person, ar)}</option>)}
          </OrgSelect>
        </Field>
      )}
      <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-4 shrink-0 accent-primary" checked={mandatory} onChange={(event) => setMandatory(event.target.checked)} />{t('ledger.org.requireReviewForPosition')}</label>
      {available.length > 0 && (
        <fieldset className="min-w-0 rounded-md border border-hairline px-3">
          <legend className="px-1 text-sm font-medium">{t('ledger.org.optionalCheckpoints')}</legend>
          {available.map((item) => (
            <label key={item.name} className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={via.has(item.name)} onChange={(event) => {
                const checked = event.target.checked
                setVia((current) => { const next = new Set(current); if (checked) next.add(item.name); else next.delete(item.name); return next })
              }} />
              <bdi className="break-words">{designationName(item, ar)}</bdi>
            </label>
          ))}
        </fieldset>
      )}
    </Editor>
  )
}

function ReportingEditor({ data, userId, description, close }: { data: AdminData; userId: number; description: string; close: () => void }) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [supervisor, setSupervisor] = useState(data.reporting.find((item) => item.user_id === userId)?.supervisor_id?.toString() ?? '')
  const eligible = data.people.filter((person) => person.id !== userId)
  return (
    <Editor title={t('ledger.org.editReporting')} description={description} close={close} save={() => orgApi.reporting({ user_id: userId, supervisor_id: supervisor ? Number(supervisor) : null })}>
      <Field label={t('ledger.org.supervisor')}>
        <OrgSelect value={supervisor} onChange={(event) => setSupervisor(event.target.value)}>
          <option value="">{t('ledger.org.useEmployeeSupervisor')}</option>
          {supervisor && !eligible.some((person) => person.id === Number(supervisor)) && <option value={supervisor}>{t('ledger.org.reviewerUnavailable')}</option>}
          {eligible.map((person) => <option key={person.id} value={person.id}>{personOption(person, ar)}</option>)}
        </OrgSelect>
      </Field>
    </Editor>
  )
}
