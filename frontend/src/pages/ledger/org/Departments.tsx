import { useState } from 'react'
import { Building2, Merge, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { unitLabel } from '@/lib/dutyUnits'
import { formatDmy } from '@/lib/formatDmy'
import { cn } from '@/lib/utils'
import { orgApi, type AdminData, type Department, type OrgSchema } from './adminApi'
import type { LedgerDirectoryPerson } from './directory'
import { departmentName, designationName, personName, personOption } from './labels'
import { Editor, Field, OrgSelect, PersonLine } from './OrgFields'

type Member = OrgSchema['OrgMemberRead']
type DutyRule = OrgSchema['OrgDutyRuleRead']

type Editing =
  | { kind: 'department'; department?: Department; rename?: boolean }
  | { kind: 'change'; department: Department; action: OrgSchema['OrgDepartmentChange']['action'] }
  | { kind: 'grant'; department: Department; personId?: number; member?: Member }
  | { kind: 'role' | 'remove'; department: Department; person: LedgerDirectoryPerson; member: Member }
  | { kind: 'duty'; rule?: DutyRule }
  | { kind: 'removeDuty'; rule: DutyRule }

export function Departments({ data }: { data: AdminData }) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [key, setKey] = useState<string | null>(null)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [removed, setRemoved] = useState(false)
  const [search, setSearch] = useState('')
  const [notice, setNotice] = useState('')
  const active = data.departments.filter((department) => department.active)
  const retired = data.departments.filter((department) => !department.active)
  const showRemoved = retired.length > 0 && (removed || !active.length)
  const query = search.trim().toLocaleLowerCase()
  const visible = (showRemoved ? retired : active).filter((item) => !query ||
    [item.name_en, item.name_ar].some((label) => label?.toLocaleLowerCase().includes(query)))
  const selected = visible.find((department) => department.key === key) ?? visible[0]
  const available = active[0]
  const parent = data.departments.find((item) => item.key === selected?.merged_into)
  const sections = retired.filter((item) => item.merged_into === selected?.key)
  const people = new Map(data.people.map((person) => [person.id, person]))
  const reviewer = selected?.reviewer_id != null ? people.get(selected.reviewer_id) : undefined
  const close = () => setEditing(null)
  const saved = (next: string | null) => {
    setKey(next)
    setSearch('')
    setRemoved(false)
    setNotice(t('ledger.org.saved'))
    close()
  }

  return (
    <div className="space-y-7">
      {data.unassigned.length > 0 && (
        <details className="rounded-lg border border-hairline bg-surface-tinted px-4">
          <summary className="cursor-pointer py-3 text-sm font-semibold">{t('ledger.org.unassigned', { total: data.unassigned.length })}</summary>
          <p className="mt-1 text-sm text-muted-foreground">{t('ledger.org.unassignedHelp')}</p>
          <ul className="mt-2 max-h-72 divide-y divide-hairline overflow-y-auto">
            {data.unassigned.map((id) => {
              const person = people.get(id)
              const target = selected?.active ? selected : available
              return person && (
                <li key={id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
                  <PersonLine person={person} />
                  {target && <Button type="button" size="sm" variant="outline" onClick={() => setEditing({ kind: 'grant', department: target, personId: id })}>{t('ledger.org.assignDepartment')}</Button>}
                </li>
              )
            })}
          </ul>
        </details>
      )}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id="org-department-list" className="font-semibold">{t('ledger.org.departments')} · {active.length}</h3>
            {retired.length > 0 && active.length > 0 && <Button type="button" variant="ghost" className="min-h-11" onClick={() => { setRemoved(!showRemoved); setSearch(''); setNotice('') }}>
              {showRemoved ? t('ledger.org.showActive') : t('ledger.org.showRemoved', { total: retired.length })}
            </Button>}
          </div>
          <Button type="button" className="min-h-11" onClick={() => setEditing({ kind: 'department' })}>
            <Plus aria-hidden className="size-4" />{t('ledger.org.addDepartment')}
          </Button>
        </div>
        {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
        <div className="grid min-w-0 gap-5 md:grid-cols-[minmax(12rem,16rem)_minmax(0,1fr)]">
        <aside aria-labelledby="org-department-list" className="min-w-0 space-y-2">
          <Input type="search" className="min-h-11" aria-label={t('ledger.org.departmentSearch')} placeholder={t('ledger.org.departmentSearch')} value={search} onChange={(event) => { setSearch(event.target.value); setNotice('') }} />
          {selected && <OrgSelect aria-label={t('ledger.org.department')} className="md:hidden" value={selected.key} onChange={(event) => { setKey(event.target.value); setNotice('') }}>
            {visible.map((item) => <option key={item.key} value={item.key}>{departmentName(item, ar)}</option>)}
          </OrgSelect>}
          <ul className="hidden max-h-[35rem] space-y-0.5 overflow-y-auto md:block">
            {visible.map((department) => (
              <li key={department.key}>
                <button
                  type="button"
                  aria-current={selected?.key === department.key ? 'true' : undefined}
                  className={cn('flex min-h-11 w-full items-center gap-2 rounded-md px-2.5 py-2 text-start hover:bg-surface-tinted', selected?.key === department.key && 'bg-primary-soft font-semibold')}
                  onClick={() => { setKey(department.key); setNotice('') }}
                >
                  <Building2 aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 grow break-words text-sm"><bdi>{departmentName(department, ar)}</bdi></span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {department.active ? department.members.length : t('ledger.org.inactive')}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {!visible.length && <p className="py-3 text-sm text-muted-foreground">{t(query ? 'ledger.org.noMatches' : 'ledger.org.noDepartments')}</p>}
        </aside>
        {selected && (
          <section aria-label={departmentName(selected, ar)} className="min-w-0">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-hairline pb-4">
              <div className="min-w-0">
                <h3 className="break-words text-lg font-semibold"><bdi>{departmentName(selected, ar)}</bdi></h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  {selected.active
                    ? reviewer
                      ? t('ledger.org.reviewerSummary', { reviewer: personName(reviewer, ar) })
                      : t(selected.vacant || selected.supervisor_designation || selected.primary_reviewer_id ? 'ledger.org.vacancySummary' : 'ledger.org.reportingSummary')
                    : t('ledger.org.inactiveDescription')}
                  {parent && <> {t('ledger.org.mergedInto')} <bdi>{departmentName(parent, ar)}</bdi></>}
                </p>
              </div>
              {selected.active && <Button type="button" className="min-h-11" variant="outline" onClick={() => setEditing({ kind: 'department', department: selected })}>{t('ledger.org.departmentSettings')}</Button>}
              <div className="flex w-full flex-wrap items-center gap-2">
                {selected.active ? <>
                  <Button type="button" className="min-h-11" variant="outline" onClick={() => setEditing({ kind: 'department', department: selected, rename: true })}>
                    <Pencil aria-hidden className="size-4" />{t('ledger.org.renameDepartment')}
                  </Button>
                  {sections.length ? <p className="min-w-0 break-words text-sm text-muted-foreground">{t('ledger.org.absorbed')} {sections.map((item, index) => <span key={item.key}>{index > 0 && (ar ? '، ' : ', ')}<bdi className="font-medium">{departmentName(item, ar)}</bdi></span>)}</p> : <>
                    {active.length > 1 && <Button type="button" className="min-h-11" variant="outline" onClick={() => setEditing({ kind: 'change', department: selected, action: 'merge' })}>
                      <Merge aria-hidden className="size-4" />{t('ledger.org.mergeDepartment')}
                    </Button>}
                    <Button type="button" className="min-h-11 text-destructive" variant="ghost" onClick={() => setEditing({ kind: 'change', department: selected, action: 'remove' })}>
                      <Trash2 aria-hidden className="size-4" />{t('ledger.org.removeDepartment')}
                    </Button>
                  </>}
                </> : <Button type="button" className="min-h-11" variant="outline" onClick={() => setEditing({ kind: 'change', department: selected, action: 'restore' })}>
                  <RotateCcw aria-hidden className="size-4" />{t('ledger.org.restoreDepartment')}
                </Button>}
              </div>
            </div>
            {selected.active && (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 py-4">
                  <div>
                    <h4 className="font-semibold">{t('ledger.org.memberships')}</h4>
                    <p className="mt-1 text-sm text-muted-foreground">{t('ledger.org.membershipHelp')}</p>
                  </div>
                  {data.people.some((person) => !person.departments.includes(selected.key)) && (
                    <Button type="button" onClick={() => setEditing({ kind: 'grant', department: selected })}>
                      <Plus aria-hidden className="size-4" />{t('ledger.org.addMember')}
                    </Button>
                  )}
                </div>
                {selected.members.length > 0 ? (
                  <ul className="divide-y divide-hairline border-y border-hairline">
                    {selected.members.map((member) => {
                      const person = people.get(member.user_id)
                      const designation = data.designations.find((item) => item.name === member.designation)
                      return person && (
                        <li key={member.user_id} className="grid min-w-0 gap-2 px-1 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-center">
                          <PersonLine person={person} />
                          <div className="min-w-0 space-y-0.5 text-sm">
                            <p>{member.primary ? t('ledger.org.primaryMember') : t('ledger.org.additionalMember')}</p>
                            {member.expires_on && <p className="text-xs text-muted-foreground">{t('ledger.org.expiresOn')} <bdi dir="ltr" className="tabular-nums">{formatDmy(member.expires_on)}</bdi></p>}
                            {designation && <p className="break-words"><bdi>{designationName(designation, ar)}</bdi></p>}
                            {member.can_manage && <p className="text-xs text-muted-foreground">{t('ledger.org.designatedManager')}</p>}
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <Button type="button" size="sm" variant="outline" aria-label={t('ledger.org.editRoleFor', { name: personName(person, ar) })} onClick={() => setEditing({ kind: 'role', department: selected, person, member })}>
                              {t('ledger.org.editRole')}
                            </Button>
                            {member.additional && (
                              <>
                                <Button type="button" size="sm" variant="ghost" aria-label={t('ledger.org.editExpiryFor', { name: personName(person, ar) })} onClick={() => setEditing({ kind: 'grant', department: selected, personId: person.id, member })}>{t('ledger.org.editExpiry')}</Button>
                                <Button type="button" size="sm" variant="ghost" aria-label={t('ledger.org.removeMemberFor', { name: personName(person, ar) })} onClick={() => setEditing({ kind: 'remove', department: selected, person, member })}>{t('ledger.org.remove')}</Button>
                              </>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                ) : <p className="border-t border-hairline py-4 text-sm text-muted-foreground">{t('ledger.org.noMembers')}</p>}
              </>
            )}
          </section>
        )}
      </div>

      </div>
      <section aria-labelledby="org-duty-rules" className="border-t border-hairline pt-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 id="org-duty-rules" className="font-semibold">{t('ledger.org.dutyRules')}</h3>
            <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t('ledger.org.dutyRuleHelp')}</p>
          </div>
          {available && data.duty_options.length > 0 && (
            <Button type="button" variant="outline" onClick={() => setEditing({ kind: 'duty' })}>
              <Plus aria-hidden className="size-4" />{t('ledger.org.addDutyRule')}
            </Button>
          )}
        </div>
        {data.duty_rules.length > 0 ? (
          <ul className="mt-3 divide-y divide-hairline border-y border-hairline">
            {data.duty_rules.map((rule) => {
              const department = data.departments.find((item) => item.key === rule.department)
              return (
                <li key={JSON.stringify([rule.unit, rule.designation])} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3 text-sm">
                  <div className="min-w-0">
                    <p className="break-words font-medium"><bdi>{unitLabel(rule.unit, t)}</bdi><span aria-hidden> · </span><bdi>{rule.designation ?? t('ledger.org.anyDutyPost')}</bdi></p>
                    <p className="text-muted-foreground"><bdi>{department ? departmentName(department, ar) : rule.department}</bdi></p>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <Button type="button" size="sm" variant="outline" onClick={() => setEditing({ kind: 'duty', rule })}>{t('ledger.org.editDutyRule')}</Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditing({ kind: 'removeDuty', rule })}>{t('ledger.org.remove')}</Button>
                  </div>
                </li>
              )
            })}
          </ul>
        ) : <p className="mt-3 text-sm text-muted-foreground">{t('ledger.org.noDutyRules')}</p>}
      </section>

      {editing?.kind === 'department' && <DepartmentEditor data={data} department={editing.department} rename={editing.rename} close={close} saved={saved} />}
      {editing?.kind === 'change' && <DepartmentChange data={data} department={editing.department} action={editing.action} close={close} saved={saved} />}
      {editing?.kind === 'grant' && <GrantEditor data={data} department={editing.department} personId={editing.personId} member={editing.member} close={close} saved={saved} />}
      {editing?.kind === 'role' && <RoleEditor data={data} department={editing.department} person={editing.person} member={editing.member} close={close} />}
      {editing?.kind === 'duty' && <DutyEditor data={data} rule={editing.rule} close={close} />}
      {editing?.kind === 'remove' && (
        <Editor
          danger title={t('ledger.org.removeMembership')} submitLabel={t('ledger.org.remove')}
          description={t('ledger.org.removeMembershipHelp', { name: personName(editing.person, ar), department: departmentName(editing.department, ar) })}
          close={close} save={() => orgApi.removeMembership(editing.department.key, editing.member.user_id)}
        />
      )}
      {editing?.kind === 'removeDuty' && (
        <Editor
          danger title={t('ledger.org.removeDutyRule')} submitLabel={t('ledger.org.remove')}
          description={t('ledger.org.removeDutyRuleHelp')}
          close={close} save={() => orgApi.dutyRule({ ...editing.rule, department: null })}
        />
      )}
    </div>
  )
}

function DepartmentChange({ data, department, action, close, saved }: {
  data: AdminData; department: Department; action: OrgSchema['OrgDepartmentChange']['action']
  close: () => void; saved: (key: string | null) => void
}) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [target, setTarget] = useState('')
  const primary = new Set(department.members.filter((member) => member.primary).map((member) => member.user_id))
  const additional = department.members.filter((member) => member.additional).map((member) => member.user_id)
  const title = t(`ledger.org.${action}Department`)
  const restoring = action === 'restore'
  return (
    <Editor title={title} description={t(`ledger.org.${action}Help`)} submitLabel={action === 'merge' ? t('ledger.org.confirmMerge') : title}
      danger={action === 'remove'} close={close} ready={action !== 'merge' || Boolean(target)}
      save={() => orgApi.changeDepartment({ key: department.key, action, target: restoring ? department.merged_into : target || null, primary_ids: [...primary], additional_ids: additional })}
      onSaved={() => saved(restoring ? department.key : target || null)}>
      <div className="min-w-0 rounded-md bg-surface-tinted p-3">
        <p className="wrap-anywhere font-semibold"><bdi>{departmentName(department, ar)}</bdi></p>
        {!restoring && <p className="mt-1 text-sm text-muted-foreground">{t('ledger.org.affected', { primary: primary.size, additional: additional.length })}</p>}
      </div>
      {!restoring && primary.size > 0 && <details>
        <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">{t('ledger.org.primaryPeople')}</summary>
        <ul className="divide-y divide-hairline">
          {data.people.filter((person) => primary.has(person.id)).map((person) => <li key={person.id} className="py-2"><PersonLine person={person} /></li>)}
        </ul>
      </details>}
      {action === 'merge' && <Field label={t('ledger.org.mergeDestination')}>
        <OrgSelect required value={target} onChange={(event) => setTarget(event.target.value)}>
          <option value="">{t('ledger.org.chooseDepartment')}</option>
          {data.departments.filter((item) => item.active && item.key !== department.key).map((item) => (
            <option key={item.key} value={item.key}>{departmentName(item, ar)}</option>
          ))}
        </OrgSelect>
      </Field>}
      <p className="text-sm text-muted-foreground">{t('ledger.org.keepHistory')}</p>
    </Editor>
  )
}

function DepartmentEditor({ data, department, rename = false, close, saved }: {
  data: AdminData; department?: Department; rename?: boolean; close: () => void; saved: (key: string) => void
}) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [name, setName] = useState(department?.name_en ?? '')
  const [arabic, setArabic] = useState(department?.name_ar ?? (department && /\p{Script=Arabic}/u.test(department.name_en) ? department.name_en : ''))
  const [position, setPosition] = useState(department?.supervisor_designation ?? '')
  const [reviewer, setReviewer] = useState(department?.primary_reviewer_id?.toString() ?? '')
  const key = department?.key ?? name.trim()
  const management = data.designations.filter((designation) => designation.level !== 'employee')
  const holders = department?.members.flatMap((member) => {
    const person = data.people.find((candidate) => candidate.id === member.user_id)
    const title = member.designation ?? person?.position
    return person && management.some((item) => item.name === title) && (!position || position === title) ? [person] : []
  }) ?? []
  return (
    <Editor
      title={t(rename ? 'ledger.org.renameDepartment' : department ? 'ledger.org.departmentSettings' : 'ledger.org.addDepartment')}
      description={t('ledger.org.departmentSettingsHelp')}
      close={close}
      ready={Boolean(name.trim() && arabic.trim())}
      onSaved={() => saved(key)}
      save={() => orgApi.department({ key, name_en: name.trim(), name_ar: arabic.trim(), active: true, rename_only: rename, supervisor_designation: position || null, primary_reviewer_id: reviewer ? Number(reviewer) : null, create: !department })}
    >
      <Field label={t('ledger.org.englishName')}><Input dir="ltr" required maxLength={128} value={name} onChange={(event) => setName(event.target.value)} /></Field>
      <Field label={t('ledger.org.arabicName')}><Input dir="rtl" required maxLength={128} value={arabic} onChange={(event) => setArabic(event.target.value)} /></Field>
      {department && !rename && (
        <>
          <Field label={t('ledger.org.supervisorDesignation')}>
            <OrgSelect value={position} onChange={(event) => { setPosition(event.target.value); setReviewer('') }}>
              <option value="">{t('ledger.org.useReportingLine')}</option>
              {management.map((item) => <option key={item.name} value={item.name}>{designationName(item, ar)}</option>)}
            </OrgSelect>
          </Field>
          <Field label={t('ledger.org.primaryReviewer')}>
            <OrgSelect value={reviewer} onChange={(event) => setReviewer(event.target.value)}>
              <option value="">{t('ledger.org.noNamedReviewer')}</option>
              {reviewer && !holders.some((person) => person.id === Number(reviewer)) && <option value={reviewer}>{t('ledger.org.reviewerUnavailable')}</option>}
              {holders.map((person) => <option key={person.id} value={person.id}>{personOption(person, ar)}</option>)}
            </OrgSelect>
          </Field>
          <p className="text-sm text-muted-foreground">{t('ledger.org.replacementHelp')}</p>

        </>
      )}
    </Editor>
  )
}

function GrantEditor({ data, department, personId, member, close, saved }: {
  data: AdminData; department: Department; personId?: number; member?: Member; close: () => void; saved: (key: string) => void
}) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [target, setTarget] = useState(department.key)
  const [id, setId] = useState(personId?.toString() ?? '')
  const [expiry, setExpiry] = useState(member?.expires_on ?? '')
  const candidates = data.people.filter((person) => !person.departments.includes(target) || person.id === member?.user_id)
  return (
    <Editor
      title={t(member ? 'ledger.org.editExpiry' : 'ledger.org.addMember')}
      description={t('ledger.org.extraMembershipHelp')}
      close={close} ready={Boolean(id && candidates.some((person) => person.id === Number(id)))}
      onSaved={() => saved(target)}
      save={() => orgApi.membership({ department: target, user_id: Number(id), expires_on: expiry || null })}
    >
      <Field label={t('ledger.org.department')}>
        <OrgSelect value={target} onChange={(event) => { setTarget(event.target.value); setId(personId?.toString() ?? '') }} disabled={Boolean(member)}>
          {data.departments.filter((item) => item.active).map((item) => <option key={item.key} value={item.key}>{departmentName(item, ar)}</option>)}
        </OrgSelect>
      </Field>
      <Field label={t('ledger.org.employee')}>
        <OrgSelect required value={id} onChange={(event) => setId(event.target.value)} disabled={Boolean(member)}>
          <option value="">{t('ledger.org.chooseEmployee')}</option>
          {candidates.map((person) => <option key={person.id} value={person.id}>{personOption(person, ar)}</option>)}
        </OrgSelect>
      </Field>
      <Field label={t('ledger.org.expiry')}><Input type="date" dir="ltr" value={expiry} onChange={(event) => setExpiry(event.target.value)} /></Field>
    </Editor>
  )
}

function RoleEditor({ data, department, person, member, close }: {
  data: AdminData; department: Department; person: LedgerDirectoryPerson; member: Member; close: () => void
}) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [position, setPosition] = useState(member.designation ?? '')
  const [manage, setManage] = useState(member.can_manage)
  return (
    <Editor title={t('ledger.org.editRole')} description={personName(person, ar)} close={close} save={() => orgApi.memberRole({ department: department.key, user_id: person.id, designation: position || null, can_manage: manage })}>
      <Field label={t('ledger.org.designationInDepartment')}>
        <OrgSelect value={position} onChange={(event) => setPosition(event.target.value)}>
          <option value="">{t('ledger.org.useEmployeeDesignation')}</option>
          {data.designations.map((item) => <option key={item.name} value={item.name}>{designationName(item, ar)}</option>)}
        </OrgSelect>
      </Field>
      <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-4 shrink-0 accent-primary" checked={manage} onChange={(event) => setManage(event.target.checked)} />{t('ledger.org.manageDepartment')}</label>
    </Editor>
  )
}

function DutyEditor({ data, rule, close }: { data: AdminData; rule?: DutyRule; close: () => void }) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [unit, setUnit] = useState(rule?.unit ?? '')
  const [post, setPost] = useState(rule?.designation ?? '')
  const [department, setDepartment] = useState(rule?.department ?? '')
  const posts = data.duty_options.find((item) => item.unit === unit)?.designations ?? []
  return (
    <Editor title={t(rule ? 'ledger.org.editDutyRule' : 'ledger.org.addDutyRule')} description={t('ledger.org.dutyRuleHelp')} close={close} ready={Boolean(unit && department)} save={() => orgApi.dutyRule({ unit, designation: post || null, department })}>
      <Field label={t('ledger.org.dutyUnit')}>
        <OrgSelect required disabled={Boolean(rule)} value={unit} onChange={(event) => { setUnit(event.target.value); setPost('') }}>
          <option value="">{t('ledger.org.chooseDutyUnit')}</option>
          {rule && !data.duty_options.some((item) => item.unit === rule.unit) && <option value={rule.unit}>{unitLabel(rule.unit, t)}</option>}
          {data.duty_options.map((item) => <option key={item.unit} value={item.unit}>{unitLabel(item.unit, t)}</option>)}
        </OrgSelect>
      </Field>
      <Field label={t('ledger.org.dutyPost')}>
        <OrgSelect disabled={Boolean(rule)} value={post} onChange={(event) => setPost(event.target.value)}>
          <option value="">{t('ledger.org.anyDutyPost')}</option>
          {rule?.designation && !posts.includes(rule.designation) && <option value={rule.designation}>{rule.designation}</option>}
          {posts.map((item) => <option key={item} value={item}>{item}</option>)}
        </OrgSelect>
      </Field>
      <Field label={t('ledger.org.department')}>
        <OrgSelect required value={department} onChange={(event) => setDepartment(event.target.value)}>
          <option value="">{t('ledger.org.chooseDepartment')}</option>
          {data.departments.filter((item) => item.active).map((item) => <option key={item.key} value={item.key}>{departmentName(item, ar)}</option>)}
        </OrgSelect>
      </Field>
    </Editor>
  )
}
