import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { orgApi, type AdminData, type Designation } from './adminApi'
import { designationName } from './labels'
import { Editor, Field, OrgSelect } from './OrgFields'

export function DirectRules({ data }: { data: AdminData }) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [sender, setSender] = useState('')
  const [editing, setEditing] = useState(false)
  const current = data.designations.find((item) => item.name === sender) ?? data.designations[0]
  return (
    <section aria-labelledby="org-direct-rules" className="space-y-4">
      <div>
        <h3 id="org-direct-rules" className="font-semibold">{t('ledger.org.directRules')}</h3>
        <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t('ledger.org.directRulesHelp')}</p>
      </div>
      {current ? (
        <>
          <div className="max-w-md">
            <Field label={t('ledger.org.senderDesignation')}>
              <OrgSelect value={current.name} onChange={(event) => setSender(event.target.value)}>
                {data.designations.map((item) => <option key={item.name} value={item.name}>{designationName(item, ar)}</option>)}
              </OrgSelect>
            </Field>
          </div>
          <div className="border-y border-hairline py-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h4 className="text-sm font-semibold">{t('ledger.org.allowedRecipients')}</h4>
                <p className="mt-1 text-sm text-muted-foreground">{t(current.direct_to == null ? 'ledger.org.defaultPolicy' : 'ledger.org.customPolicy')}</p>
              </div>
              <Button type="button" variant="outline" onClick={() => setEditing(true)}>{t('ledger.org.editDirectRule')}</Button>
            </div>
            {current.direct_to == null ? (
              <p className="mt-3 max-w-prose text-sm">{t(`ledger.org.defaultDirect.${current.level}`)}</p>
            ) : current.direct_to.length ? (
              <ul className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
                {data.designations.filter((item) => current.direct_to?.includes(item.name)).map((item) => (
                  <li key={item.name} className="break-words"><bdi>{designationName(item, ar)}</bdi></li>
                ))}
              </ul>
            ) : <p className="mt-3 text-sm">{t('ledger.org.noDirectRecipients')}</p>}
          </div>
          {editing && <DirectRuleEditor sender={current} designations={data.designations} close={() => setEditing(false)} />}
        </>
      ) : <p className="text-sm text-muted-foreground">{t('ledger.org.noDesignations')}</p>}
    </section>
  )
}

function DirectRuleEditor({ sender, designations, close }: { sender: Designation; designations: Designation[]; close: () => void }) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [mode, setMode] = useState(sender.direct_to == null ? 'default' : 'custom')
  const [selected, setSelected] = useState(new Set(sender.direct_to ?? []))
  const [search, setSearch] = useState('')
  const needle = search.trim().toLocaleLowerCase()
  const shown = needle ? designations.filter((item) => item.name.toLocaleLowerCase().includes(needle) || item.name_ar?.toLocaleLowerCase().includes(needle)) : designations
  return (
    <Editor title={t('ledger.org.editDirectRule')} description={designationName(sender, ar)} close={close} save={() => orgApi.directRule({ sender: sender.name, recipients: mode === 'default' ? null : [...selected] })}>
      <Field label={t('ledger.org.directPolicy')}>
        <OrgSelect value={mode} onChange={(event) => setMode(event.target.value)}>
          <option value="default">{t('ledger.org.defaultPolicy')}</option>
          <option value="custom">{t('ledger.org.customPolicy')}</option>
        </OrgSelect>
      </Field>
      {mode === 'default' ? (
        <p className="text-sm text-muted-foreground">{t(`ledger.org.defaultDirect.${sender.level}`)}</p>
      ) : (
        <>
          <Field label={t('ledger.org.designationSearch')}><Input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></Field>
          <fieldset className="min-w-0 rounded-md border border-hairline px-3">
            <legend className="px-1 text-sm font-medium">{t('ledger.org.allowedRecipients')}</legend>
            {shown.length > 0 ? shown.map((item) => (
              <label key={item.name} className="flex min-h-11 items-center gap-2 text-sm">
                <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={selected.has(item.name)} onChange={(event) => {
                  const checked = event.target.checked
                  setSelected((current) => { const next = new Set(current); if (checked) next.add(item.name); else next.delete(item.name); return next })
                }} />
                <bdi className="break-words">{designationName(item, ar)}</bdi>
              </label>
            )) : <p className="py-2 text-sm text-muted-foreground">{t('ledger.org.noDesignations')}</p>}
          </fieldset>
          {selected.size === 0 && <p className="text-sm text-muted-foreground">{t('ledger.org.noDirectRecipients')}</p>}
        </>
      )}
    </Editor>
  )
}
