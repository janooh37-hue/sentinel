import { useId, useState } from 'react'
import { ArrowUpDown, History } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { PostReaderBody, PostReaderFiles } from './PostReaderContent'
import { PostReaderPerson, PostReaderTime } from './PostReaderFields'
import { PostAudience, PostRouteRail, type RouteDirectory } from './PostRoutePreview'
import { diffPostText, postBodyText } from './postVersionDiff'
import type { PostDetail, PostLink, PostPerson } from './postApi'
import type { PostRouteVersion } from './postFlowApi'

export function PostRouteHistory({ post, directory }: {
  post: PostDetail
  directory?: RouteDirectory
}): React.JSX.Element | null {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose' })
  const heading = useId()
  const route = post.routing
  if (!route) return null
  const versions = route.versions
  const original = versions.find(({ revision }) => revision === route.original_revision)
  const latest = versions.at(-1)
  return (
    <section className="@container mt-5 border-t border-hairline pt-4" aria-labelledby={heading}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2">
        <h3 id={heading} className="text-sm font-semibold">{t('route.title')}</h3>
        {route.events.length > 0 && (
          <HistoryDialog post={post} />
        )}
      </div>
      <PostRouteRail
        sender={<PostReaderPerson person={post.sender} language={i18n.language} />}
        steps={route.steps}
        people={post.target_recipients}
        departments={post.departments}
        directory={directory}
        post={post}
      />
      {route.recall_holder && (
        <p className="mt-2 text-xs text-muted-foreground">
          {t('route.recallHolder')}{' '}
          <PostReaderPerson person={route.recall_holder} language={i18n.language} />
        </p>
      )}
      {(original || versions.length > 1) && (
        <div className="mt-3 flex flex-wrap items-center gap-x-2 border-t border-hairline pt-1">
          {latest && (
            <p className="me-auto flex flex-wrap gap-x-1.5 py-2 text-xs text-muted-foreground">
              {t('version.latest')} <PostReaderPerson person={latest.actor} language={i18n.language} /> <PostReaderTime at={latest.at} />
            </p>
          )}
          {original && <OriginalDialog postId={post.id} original={original} directory={directory} />}
          {versions.length > 1 && <CompareDialog versions={versions} directory={directory} />}
        </div>
      )}
      {route.notes.length > 0 && (
        <details className="mt-3 border-t border-hairline">
          <summary className="min-h-11 cursor-pointer py-2.5 text-sm font-semibold">{t('review.notes')}</summary>
          <ul className="divide-y divide-hairline">
            {route.notes.map((note, index) => (
              <li key={`${note.actor.id}:${note.at}:${index}`} className="space-y-1.5 py-2.5 text-sm">
                <p className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <strong><PostReaderPerson person={note.actor} language={i18n.language} /></strong>
                  <span className="text-xs text-muted-foreground"><PostReaderTime at={note.at} /></span>
                </p>
                <p className="whitespace-pre-wrap wrap-anywhere" dir="auto">{note.body}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}

function HistoryDialog({ post }: { post: PostDetail }): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose' })
  return (
    <DialogRoot>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="min-h-11">
          <History className="size-4 shrink-0" aria-hidden />{t('route.history')}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-2xl">
        <DialogHeader className="pe-16">
          <DialogTitle>{t('route.history')}</DialogTitle>
          <DialogDescription><bdi dir="ltr">{post.ref}</bdi></DialogDescription>
        </DialogHeader>
        <ol className="min-h-0 flex-1 divide-y divide-hairline overflow-auto overscroll-contain px-4 sm:px-6">
          {post.routing?.events.map((event, index) => (
            <li key={`${event.at}:${event.action}:${index}`} className="space-y-1 py-3 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <p className="font-semibold">{t([`event.${event.action}`, 'event.update'])}</p>
                <span className="text-xs text-muted-foreground"><PostReaderTime at={event.at} /></span>
              </div>
              <p className="text-xs text-muted-foreground">
                {event.actor ? <PostReaderPerson person={event.actor} language={i18n.language} /> : t('route.administration')}
                {' · '}{t('version.number', { revision: event.revision })}
              </p>
              {event.reason && <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">{event.reason}</p>}
            </li>
          ))}
        </ol>
      </DialogContent>
    </DialogRoot>
  )
}

function OriginalDialog({ postId, original, directory }: {
  postId: number
  original: PostRouteVersion
  directory?: RouteDirectory
}): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose' })
  return (
    <DialogRoot>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="min-h-11">{t('version.original')}</Button>
      </DialogTrigger>
      <DialogContent className="max-w-3xl">
        <DialogHeader className="pe-16">
          <DialogTitle>{t('version.original')}</DialogTitle>
          <DialogDescription>
            <PostReaderPerson person={original.actor} language={i18n.language} />{' · '}
            <PostReaderTime at={original.at} />
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-auto overscroll-contain p-4 sm:p-6">
          <h3 className="text-lg font-semibold wrap-anywhere"><bdi>{original.subject}</bdi></h3>
          <p className="text-sm text-muted-foreground">
            {t('recipients.label')}{' '}
            <PostAudience people={original.recipients} departments={original.departments} directory={directory} language={i18n.language} />
          </p>
          <p className="text-xs text-muted-foreground">{t(`level.${original.level}`)} · {t(`priority.${original.priority}`)}</p>
          <PostReaderBody html={original.body_html} />
          {original.files.length > 0 && <PostReaderFiles files={original.files} postId={postId} />}
          {original.links.length > 0 && (
            <ul aria-label={t('version.records')} className="space-y-1 border-t border-hairline pt-2 text-sm">
              {original.links.map((link, index) => <li key={`${link.book_id}:${link.version_id}:${index}`}><VersionRecord link={link} /></li>)}
            </ul>
          )}
        </div>
      </DialogContent>
    </DialogRoot>
  )
}

function CompareDialog({ versions, directory }: { versions: PostRouteVersion[]; directory?: RouteDirectory }) {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.version' })
  const [open, setOpen] = useState(false)
  return (
    <DialogRoot open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="min-h-11">
          <ArrowUpDown className="size-4 shrink-0" aria-hidden />{t('compare')}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-3xl">
        <DialogHeader className="pe-16">
          <DialogTitle>{t('compare')}</DialogTitle>
          <DialogDescription>{t('compareHelp')}</DialogDescription>
        </DialogHeader>
        {open && <VersionComparison versions={versions} directory={directory} />}
      </DialogContent>
    </DialogRoot>
  )
}

function VersionComparison({ versions, directory }: { versions: PostRouteVersion[]; directory?: RouteDirectory }) {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose' })
  const field = useId()
  const [older, setOlder] = useState(versions[0].revision)
  const [newer, setNewer] = useState(versions[versions.length - 1].revision)
  const old = versions.find(({ revision }) => revision === older)
  const next = versions.find(({ revision }) => revision === newer)
  const locale = new Intl.NumberFormat(i18n.language, { numberingSystem: 'latn' })
  const options = versions.map(({ revision, actor }) => (
    <option key={revision} value={revision}>
      {t('version.number', { revision: locale.format(revision) })} · {i18n.dir() === 'rtl' ? (actor.name_ar || actor.name) : actor.name}
    </option>
  ))
  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-auto overscroll-contain p-4 sm:p-6">
      <div className="grid gap-2 sm:grid-cols-2">
        <div>
          <label htmlFor={`${field}-old`} className="mb-1 block text-sm font-medium">{t('version.before')}</label>
          <select id={`${field}-old`} className={`${NATIVE_SELECT} min-h-11 w-full`} value={older} onChange={(e) => setOlder(Number(e.currentTarget.value))}>{options}</select>
        </div>
        <div>
          <label htmlFor={`${field}-new`} className="mb-1 block text-sm font-medium">{t('version.after')}</label>
          <select id={`${field}-new`} className={`${NATIVE_SELECT} min-h-11 w-full`} value={newer} onChange={(e) => setNewer(Number(e.currentTarget.value))}>{options}</select>
        </div>
      </div>
      {old && next && old !== next ? <VersionDiff before={old} after={next} directory={directory} /> : (
        <p className="text-sm text-muted-foreground">{t('version.chooseDifferent')}</p>
      )}
    </div>
  )
}

function VersionDiff({ before, after, directory }: { before: PostRouteVersion; after: PostRouteVersion; directory?: RouteDirectory }) {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose' })
  const bodyBefore = postBodyText(before.body_html)
  const bodyAfter = postBodyText(after.body_html)
  const peopleBefore = changesByKey(before.recipients, after.recipients, (person) => person.id)
  const peopleAfter = changesByKey(after.recipients, before.recipients, (person) => person.id)
  const departmentsBefore = before.departments.filter((department) => !after.departments.includes(department))
  const departmentsAfter = after.departments.filter((department) => !before.departments.includes(department))
  const filesBefore = changesByKey(before.files, after.files, (file) => file.id)
  const filesAfter = changesByKey(after.files, before.files, (file) => file.id)
  const recordKey = (link: PostLink) => `${link.book_id}:${link.version_id}:${link.access}`
  const recordsBefore = changesByKey(before.links, after.links, recordKey)
  const recordsAfter = changesByKey(after.links, before.links, recordKey)
  const hasPeopleChanges = peopleBefore.length + peopleAfter.length + departmentsBefore.length + departmentsAfter.length > 0
  const changed = before.subject !== after.subject || before.body_html !== after.body_html || hasPeopleChanges ||
    before.level !== after.level || before.priority !== after.priority || filesBefore.length + filesAfter.length + recordsBefore.length + recordsAfter.length > 0
  if (!changed) return <p className="text-sm text-muted-foreground">{t('version.noVisibleChanges')}</p>
  const audience = (people: PostPerson[], departments: string[]) => (
    <PostAudience people={people} departments={departments} directory={directory} language={i18n.language} />
  )
  return (
    <div className="space-y-3">
      <p className="flex flex-wrap gap-3 text-xs"><ChangeMark added={false}>{t('version.removed')}</ChangeMark><ChangeMark added>{t('version.added')}</ChangeMark></p>
      {before.subject !== after.subject && <DiffText title={t('version.subject')} before={before.subject} after={after.subject} />}
      {bodyBefore !== bodyAfter && <DiffText title={t('version.body')} before={bodyBefore} after={bodyAfter} />}
      {bodyBefore === bodyAfter && before.body_html !== after.body_html && <p className="text-sm text-muted-foreground">{t('version.formatting')}</p>}
      {hasPeopleChanges && (
        <DiffField title={t('version.audience')}>
          {peopleBefore.length + departmentsBefore.length > 0 && <ChangeMark added={false}>{audience(peopleBefore, departmentsBefore)}</ChangeMark>}
          {peopleAfter.length + departmentsAfter.length > 0 && <ChangeMark added>{audience(peopleAfter, departmentsAfter)}</ChangeMark>}
        </DiffField>
      )}
      {before.level !== after.level && <DiffField title={t('confidentiality')}><ChangeMark added={false}>{t(`level.${before.level}`)}</ChangeMark><ChangeMark added>{t(`level.${after.level}`)}</ChangeMark></DiffField>}
      {before.priority !== after.priority && <DiffField title={t('priority.label')}><ChangeMark added={false}>{t(`priority.${before.priority}`)}</ChangeMark><ChangeMark added>{t(`priority.${after.priority}`)}</ChangeMark></DiffField>}
      {filesBefore.length + filesAfter.length > 0 && (
        <DiffField title={t('version.files')}>
          {filesBefore.map((file) => <ChangeMark key={`removed:${file.id}`} added={false}><bdi>{file.name}</bdi></ChangeMark>)}
          {filesAfter.map((file) => <ChangeMark key={`added:${file.id}`} added><bdi>{file.name}</bdi></ChangeMark>)}
        </DiffField>
      )}
      {recordsBefore.length + recordsAfter.length > 0 && (
        <DiffField title={t('version.records')}>
          {recordsBefore.map((link, index) => <ChangeMark key={`removed:${recordKey(link)}:${index}`} added={false}><VersionRecord link={link} /></ChangeMark>)}
          {recordsAfter.map((link, index) => <ChangeMark key={`added:${recordKey(link)}:${index}`} added><VersionRecord link={link} /></ChangeMark>)}
        </DiffField>
      )}
    </div>
  )
}

function changesByKey<T>(left: T[], right: T[], key: (item: T) => string | number): T[] {
  const counts = new Map<string | number, number>()
  for (const item of right) {
    const id = key(item)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return left.filter((item) => {
    const id = key(item)
    const count = counts.get(id) ?? 0
    if (count === 0) return true
    counts.set(id, count - 1)
    return false
  })
}

function DiffText({ title, before, after }: { title: string; before: string; after: string }) {
  return (
    <section className="border-t border-hairline pt-2.5">
      <h4 className="mb-1 text-sm font-semibold">{title}</h4>
      <p dir="auto" className="text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">
        {diffPostText(before, after).map(({ kind, text }, index) => kind === 'same'
          ? <span key={index}>{text}</span>
          : <ChangeMark key={index} added={kind === 'added'}>{text}</ChangeMark>)}
      </p>
    </section>
  )
}

function DiffField({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-t border-hairline pt-2.5">
      <h4 className="mb-1 text-sm font-semibold">{title}</h4>
      <div className="flex flex-wrap gap-2 text-sm wrap-anywhere">{children}</div>
    </section>
  )
}

function ChangeMark({ added, children }: { added: boolean; children: React.ReactNode }) {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.version' })
  const Mark = added ? 'ins' : 'del'
  return (
    <Mark className={added ? 'bg-success-soft text-success underline' : 'bg-accent-soft text-destructive-text line-through'}>
      <span className="sr-only">{t(added ? 'added' : 'removed')}: </span>{children}
    </Mark>
  )
}

function VersionRecord({ link }: { link: PostLink }) {
  const { t } = useTranslation()
  if (link.access === 'restricted' || link.book_id === null) return <>{t('ledger.post.read.restricted')}</>
  return (
    <>
      {link.ref && <bdi dir="ltr" className="font-mono text-xs tabular-nums">{link.ref}</bdi>}
      {link.subject && <> <bdi>{link.subject}</bdi></>}
    </>
  )
}
