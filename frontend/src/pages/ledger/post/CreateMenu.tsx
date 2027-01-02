import { ChevronDown, ClipboardPlus, FilePlus2, PenLine, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ServiceArtwork } from '@/components/ui/service-artwork'
import { serviceHref } from '@/lib/quickActions'
import { cn } from '@/lib/utils'

import { ledgerReturnState, type BooksLedgerPlace, type LedgerPaperService } from '../booksLedgerReturn'

const KINDS = {
  message: { artwork: 'message', icon: PenLine, label: 'ledger.post.create.message', hint: 'ledger.post.create.messageHint' },
  'General Book': { artwork: 'general-book', icon: FilePlus2, label: 'ledger.booksDesk.newBook', hint: 'ledger.post.create.bookHint' },
  Report: { artwork: 'report', icon: ClipboardPlus, label: 'ledger.booksDesk.newReport', hint: 'ledger.post.create.reportHint' },
} as const

/** The desk's one way to start a message, a book or a report. */
export function CreateMenu({ message, papers, place, onMessage, rail = false }: {
  /** The person may write for a department. */
  message: boolean
  papers: LedgerPaperService[]
  place: BooksLedgerPlace
  onMessage: () => void
  /** Fills the desktop rail; otherwise it sits in the list header on the page's own surface. */
  rail?: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const kinds: (keyof typeof KINDS)[] = message ? ['message', ...papers] : papers
  const trigger = cn(
    'group flex h-11 min-w-11 items-center gap-2 rounded-full border border-rail-faint/60! bg-rail-2 text-sm font-semibold text-white transition-colors hover:bg-rail-3 data-[state=open]:bg-rail-3 motion-reduce:transition-none',
    rail && 'w-full focus-visible:outline-white!',
  )
  const first = kinds[0]
  if (!first) return null
  if (kinds.length === 1) {
    // One permitted kind needs no list: the button is that action.
    const Icon = KINDS[first].icon
    const className = cn(trigger, 'justify-center px-4', !rail && 'max-[359px]:px-0')
    const body = <><Icon aria-hidden className="size-4" /><span className={rail ? undefined : 'whitespace-nowrap max-[359px]:sr-only'}>{t(KINDS[first].label)}</span></>
    return first === 'message'
      ? <button type="button" className={className} onClick={onMessage}>{body}</button>
      : <Link className={className} to={serviceHref(first)} state={ledgerReturnState(place)}>{body}</Link>
  }
  return <DropdownMenu>
    <DropdownMenuTrigger aria-label={t('ledger.post.create.label')} className={cn(trigger, rail ? 'ps-2 pe-2.5' : 'ps-2 pe-3.5 max-[359px]:pe-2')}>
      <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-white text-rail">
        <Plus className="size-3.5 transition-transform duration-200 group-data-[state=open]:rotate-45 motion-reduce:transition-none" />
      </span>
      {rail ? <>
        <span className="min-w-0 truncate">{t('ledger.post.create.label')}</span>
        <ChevronDown aria-hidden className="ms-auto size-4 shrink-0 text-rail-text transition-transform duration-200 group-data-[state=open]:rotate-180 motion-reduce:transition-none" />
      </> : <>
        {/* The narrowest phones keep the room for the open box's name. */}
        <span className="whitespace-nowrap max-[359px]:hidden sm:hidden">{t('ledger.post.create.short')}</span>
        <span className="whitespace-nowrap max-sm:hidden">{t('ledger.post.create.label')}</span>
      </>}
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" sideOffset={6} collisionPadding={12}
      className="w-[min(20rem,calc(100vw-1.5rem))] border-rail-faint/60! bg-rail-2 p-1.5 text-white">
      {kinds.map(kind => {
        const { artwork, label, hint } = KINDS[kind]
        const body = <>
          <ServiceArtwork artwork={artwork} size="menu" className="shrink-0" />
          <span className="min-w-0">
            <span className="block text-[15px] font-semibold leading-snug">{t(label)}</span>
            <span className="block text-[13px] leading-snug text-rail-text">{t(hint)}</span>
          </span>
        </>
        const row = 'gap-3 py-2.5 text-start text-white focus:bg-rail-3 data-[highlighted]:bg-rail-3'
        return kind === 'message'
          ? <DropdownMenuItem key={kind} className={row} onSelect={onMessage}>{body}</DropdownMenuItem>
          : <DropdownMenuItem key={kind} asChild className={row}>
            <Link to={serviceHref(kind)} state={ledgerReturnState(place)}>{body}</Link>
          </DropdownMenuItem>
      })}
    </DropdownMenuContent>
  </DropdownMenu>
}
