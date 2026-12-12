import { FilePlus2 } from 'lucide-react'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import type { WordReopenTrigger } from '@/components/books/BookWordActions'
import { Hint } from '@/components/ui/hint'
import { cn } from '@/lib/utils'

/** Edits to the record's own document, never to an uploaded scan: they sit
 * with the paper controls (the desk toolbar, or the phone's paper row). The
 * menu and these shortcuts share one Word mutation and one included-papers
 * workspace. */
export function RecordPaperEdits({
  onAdd,
  word,
  variant,
}: {
  onAdd?: () => void
  word?: WordReopenTrigger | null
  /** `toolbar`: 32px buttons whose words show from 1180px; `phone`: 44px buttons, Word blocked with its reason. */
  variant: 'toolbar' | 'phone'
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const id = useId()
  if (!onAdd && !word) return null
  const phone = variant === 'phone'
  const addLabel = t('books.includedPapers.addToPdf')
  const addHint = t('books.record.hint.pdf')
  const wordLabel = t('books.word.edit')
  const wordHint = t('books.word.newVersionHint')
  const button = cn(
    'inline-flex shrink-0 items-center justify-center gap-1.5 border border-hairline bg-surface font-semibold text-foreground transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none [&_svg]:text-primary',
    phone ? 'min-h-11 rounded-xl px-3.5 text-[0.8em]' : 'h-8 rounded-lg px-2 text-[0.75em]',
  )
  const words = phone ? undefined : 'hidden min-[1180px]:inline'

  const add = onAdd ? (
    <button type="button" aria-label={addLabel} aria-describedby={`${id}-pdf`} onClick={onAdd} className={button}>
      <FilePlus2 className="h-3.5 w-3.5" aria-hidden />
      <span className={words}>{addLabel}</span>
    </button>
  ) : null
  const edit = word ? (
    <button
      type="button"
      aria-label={wordLabel}
      aria-describedby={phone ? `${id}-word ${id}-pc` : `${id}-word`}
      disabled={word.disabled || phone}
      onClick={word.onClick}
      className={button}
    >
      {word.icon}
      <span className={words}>{wordLabel}</span>
    </button>
  ) : null

  return (
    <div data-print-hide className={cn('flex min-w-0 items-center gap-2', phone && 'flex-wrap')}>
      {edit && (phone ? edit : <Hint label={`${wordLabel} · ${wordHint}`} side="bottom">{edit}</Hint>)}
      {add && (phone ? add : <Hint label={`${addLabel} · ${addHint}`} side="bottom">{add}</Hint>)}
      {onAdd && <span id={`${id}-pdf`} className="sr-only">{addHint}</span>}
      {word && <span id={`${id}-word`} className="sr-only">{wordHint}</span>}
      {word && phone && (
        <span id={`${id}-pc`} className="basis-full text-[0.75em] leading-snug text-muted-foreground">{t('books.word.needsPc')}</span>
      )}
    </div>
  )
}
