import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'

import { pickEmployeeName } from '@/lib/employeeName'
import { isArabic } from '@/lib/language'
import { parseUtcMs } from '@/lib/time'

import { departmentLabel, type LedgerDirectory } from '../org/directory'
import type { PostMessage, PostPerson } from './postApi'

// The Ledger uses day/month/year and Western digits in both languages.
const timestamp = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  timeZone: 'Asia/Dubai',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  numberingSystem: 'latn',
})

export function PostReaderTime({ at }: { at: string }): React.JSX.Element {
  return (
    <time dateTime={at} dir="ltr" className="inline-block font-mono tabular-nums">
      {timestamp.format(parseUtcMs(at))}
    </time>
  )
}

export function PostReaderPerson({ person, language }: { person: PostPerson; language: string }): React.JSX.Element {
  return (
    <bdi className="[overflow-wrap:anywhere]">
      {pickEmployeeName({ name_en: person.name, name_ar: person.name_ar }, language)}
    </bdi>
  )
}

export function PostReaderEnvelope({ message, recipients = message.recipients, directory }: {
  message: PostMessage
  recipients?: PostPerson[]
  directory?: LedgerDirectory
}): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  const { sender, parent_ref, kind, department, departments } = message
  const language = i18n.language
  const comma = isArabic(language) ? '، ' : ', '
  const title = pickEmployeeName({ name_en: sender.position ?? '', name_ar: sender.position_ar ?? null }, language)

  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
      <dt className="text-muted-foreground">{t('from')}</dt>
      <dd className="min-w-0 font-medium">
        {department && <><bdi className="wrap-anywhere">{departmentLabel(directory, department, language)}</bdi> · </>}
        <PostReaderPerson person={sender} language={language} />
        {title && <bdi className="block text-xs font-normal text-muted-foreground wrap-anywhere">{title}</bdi>}
      </dd>
      {(recipients.length > 0 || departments.length > 0) && (
        <>
          <dt className="text-muted-foreground">{t('to')}</dt>
          <dd className="min-w-0">
            {departments.map((key, index) => (
              <Fragment key={key}>
                {index > 0 ? comma : null}<bdi className="wrap-anywhere">{departmentLabel(directory, key, language)}</bdi>
              </Fragment>
            ))}
            {recipients.map((person, index) => (
              <Fragment key={person.id}>
                {index > 0 || departments.length > 0 ? comma : null}
                <PostReaderPerson person={person} language={language} />
              </Fragment>
            ))}
          </dd>
        </>
      )}
      {parent_ref && (
        <>
          <dt className="text-muted-foreground">{t(kind === 'forward' ? 'forwardedFrom' : 'inReplyTo')}</dt>
          <dd className="[overflow-wrap:anywhere]">
            <bdi dir="ltr" className="font-mono text-xs tabular-nums">
              {parent_ref}
            </bdi>
          </dd>
        </>
      )}
    </dl>
  )
}
