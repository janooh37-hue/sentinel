import { useState } from 'react'
import { Share2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { DialogRoot, DialogTrigger } from '@/components/ui/dialog'
import type { BookFolderRead } from '@/lib/api'
import { bidi } from '@/lib/bidi'
import { pickEmployeeName } from '@/lib/employeeName'
import { ShareFolderDialog } from './ShareFolderDialog'
import { FOLDERS } from './folderApi'

const KEY = 'ledger.booksDesk.folders'

/** Who can see the open Record folder; its name and count are the list's own heading. */
export function RecordFolderHeader({ folder }: { folder: BookFolderRead }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [sharing, setSharing] = useState(false)
  const isAr = i18n.language.startsWith('ar')
  const creator = pickEmployeeName({ name_en: folder.created_by_name ?? '', name_ar: folder.created_by_name_ar }, i18n.language)
  // Names, not titles: several people can share one designation, and a bare title reads like a whole group.
  const people = folder.shared_users.map((user) => {
    const name = pickEmployeeName({ name_en: user.name, name_ar: user.name_ar }, i18n.language)
    const title = isAr ? user.title_ar || user.title : user.title || user.title_ar
    return { short: name, full: title ? `${bidi(name)} (${bidi(title)})` : bidi(name) }
  })
  const departments = folder.shared_departments.map((department) => t(`${KEY}.departmentAudience`, { name: bidi(department) }))
  const audience = [...people.map((person) => bidi(person.short)), ...departments]
  const separator = isAr ? '، ' : ', '
  const audienceSentence = (items: string[]): string => t(`${KEY}.restrictedAudience`, { audience: items.join(separator) })
  const fullAudience = audienceSentence([...people.map((person) => person.full), ...departments])
  const visibleAudience = audienceSentence(audience.slice(0, 3))

  return (
    <DialogRoot open={sharing} onOpenChange={setSharing}>
      <section aria-label={folder.name} className="flex shrink-0 flex-wrap items-start justify-between gap-2 border-b border-hairline px-3 py-2">
        <p className="min-w-0 max-w-prose flex-1 basis-52 text-xs leading-relaxed text-muted-foreground">
          <span className="font-medium text-foreground">{t(`${KEY}.${folder.team ? 'teamLabel' : 'personalLabel'}`)}</span>{' · '}
          {folder.team && creator && <>{t(`${KEY}.createdBy`, { name: bidi(creator) })}{' · '}</>}
          {!folder.team ? t(`${KEY}.personalAudience`) : folder.parent_id != null || folder.retains_audience ? <>
            {t(`${FOLDERS}.${folder.parent_id != null ? 'recordInheritedAudience' : 'retainedAudience'}`)}{' '}{t(`${KEY}.bookVisibility`)}
          </> : folder.everyone ? t(`${KEY}.everyoneAudience`) : <>
            <span title={fullAudience}>
              <span aria-hidden={audience.length > 3 || undefined}>{visibleAudience}{audience.length > 3 && <> <bdi dir="ltr">+{audience.length - 3}</bdi></>}</span>
              {audience.length > 3 && <span className="sr-only">{fullAudience}</span>}
            </span>{' '}{t(`${KEY}.bookVisibility`)}
          </>}
        </p>
        {folder.team && folder.can_manage && (
          <DialogTrigger asChild><Button variant="outline" size="sm" className="pointer-coarse:min-h-11"><Share2 className="h-3.5 w-3.5" aria-hidden />{t(`${KEY}.share`)}</Button></DialogTrigger>
        )}
      </section>
      {sharing && <ShareFolderDialog folder={folder} close={() => setSharing(false)} />}
    </DialogRoot>
  )
}
