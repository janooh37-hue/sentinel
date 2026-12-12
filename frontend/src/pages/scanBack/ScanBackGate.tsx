/**
 * The once-a-day interrupt. Shows the THREE oldest stranded records, never all
 * of them — a wall of rows reads as unfixable, three reads as a task.
 *
 * The localStorage key is per-user per-day: per-user so a shared browser
 * doesn't silence the next person, per-day so it comes back tomorrow. No table,
 * no migration.
 *
 * The key is stamped the moment the gate is actually SHOWN, not when the user
 * closes it — "shown today" alone must suppress it for the rest of the day,
 * however the count moves afterward and whichever button closes it (X, Not
 * now, View all are all just visual closes; none of them writes the key).
 * Otherwise a record crossing the 24h line at 2pm would drop a second
 * full-screen modal on someone mid-task who already saw one this morning.
 */
import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Printer, X } from 'lucide-react'

import type { BookRead } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { DialogContent, DialogDescription, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { ScanBackThumb } from './ScanBackThumb'
import { ageDays, ageGroup, dismissKeyFor, today, useFileSignedCopy, useScanBack } from './useScanBack'

// Spec tiers (design doc §2): red >=30d, amber >=14d, grey below — same
// buckets `ageGroup` already defines for the page's tabs, and the same
// tokens ExpiringSoonWidget.tsx uses for its expired/critical/soon tiers.
const AGE_COLOR = { overMonth: 'text-destructive', weeks: 'text-warning', recent: 'text-muted-foreground' } as const

const SHOWN = 3

function GateRow({
  book, onFile, busy,
}: {
  book: BookRead
  onFile: (bookId: number, ref: string, f: File) => Promise<void>
  busy: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const ref = book.ref_number ?? `#${book.id}`
  const days = ageDays(book.created_at)
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3 rounded-lg px-2 py-2 hover:bg-surface-raised sm:grid-cols-[auto_minmax(0,1fr)_auto]">
      <ScanBackThumb book={book} className="w-24 sm:w-32" />
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="shrink-0 rounded bg-surface-tinted px-1.5 py-1 font-mono text-[0.7em] font-semibold">
            {ref}
          </span>
          <span className={cn('shrink-0 font-mono text-[0.68em] font-bold', AGE_COLOR[ageGroup(days)])}>
            {t('scanBack.age', { count: days })}
          </span>
        </div>
        {/* dir="auto": subjects are often Latin ("Warning Form — <name>") inside
            an RTL page, and without it the ellipsis eats the START of the string
            — the part that says which form this is. */}
        <p dir="auto" className="mt-1 truncate text-[0.78em]">{book.subject}</p>
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={() => inputRef.current?.click()}
        className="col-span-2 min-h-11 rounded-lg bg-primary px-3 py-1.5 text-[0.78em] font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-40 sm:col-span-1 sm:min-h-9"
      >
        {t('scanBack.gate.upload')}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f && !busy) void onFile(book.id, ref, f)
          e.target.value = ''
        }}
      />
    </div>
  )
}

export function ScanBackGate(): React.JSX.Element | null {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { user } = useAuth()
  const { books, count } = useScanBack('mine', pathname === '/')
  const { file, busy } = useFileSignedCopy()
  const key = dismissKeyFor(user?.id ?? 'anon')
  const [shownBefore] = useState(() => localStorage.getItem(key) === today())
  const [closed, setClosed] = useState(false)
  // Tracks "has this mount shown the gate at all", independent of `closed` —
  // `closed` alone only catches the three buttons. `<ScanBackGate />` sits
  // outside App.tsx's route-keyed <main>, so it never remounts on navigation;
  // within one mount, count can drop to 0 and rise again (an upload, then a
  // fresh record crossing the 24h line), or the pathname can swing off
  // /scan-back and back (browser Back/Forward past the modal). Either would
  // silently reopen the gate with the key already stamped if `wasShown`
  // didn't also convert that show->hide into a permanent close.
  const wasShown = useRef(false)

  // Never interrupt a deep-linked review or offer an unrelated upload over
  // an open draft. Elsewhere the queue remains available through the bell.
  const show = !shownBefore && !closed && count > 0 && pathname === '/'

  // Stamp "shown today" the instant it's actually shown — not on close — so
  // a remount later today (route change, tab reload) reads the key and
  // renders nothing, even if the user never explicitly dismissed it. And:
  // once shown in this mount, any show -> hide transition counts as closed,
  // same as clicking a button — see `wasShown` comment above.
  useEffect(() => {
    if (show) {
      wasShown.current = true
      localStorage.setItem(key, today())
    } else if (wasShown.current) {
      setClosed(true)
    }
  }, [show, key])

  if (!show) return null

  const dismiss = (): void => setClosed(true)

  return (
    <DialogRoot open onOpenChange={(next) => { if (!next) dismiss() }}>
      <DialogContent hideClose data-print-hide className="overflow-y-auto">
        <div className="relative shrink-0 border-b border-hairline px-5 py-4">
          <button
            type="button"
            onClick={dismiss}
            aria-label={t('scanBack.gate.close')}
            className="absolute top-2 end-2 grid size-11 place-items-center rounded-lg text-muted-foreground hover:bg-surface-tinted"
          >
            <X className="h-4 w-4" strokeWidth={2} aria-hidden />
          </button>
          <div className="mb-3 grid h-9 w-9 place-items-center rounded-xl bg-accent-soft text-accent">
            <Printer className="h-4 w-4" strokeWidth={1.9} aria-hidden />
          </div>
          <DialogTitle className="text-[1em]">{t('scanBack.gate.title', { count })}</DialogTitle>
          <DialogDescription className="mt-1 text-[0.85em]">{t('scanBack.gate.blurb')}</DialogDescription>
        </div>

        <div className="shrink-0 px-3 py-2">
          {books.slice(0, SHOWN).map((b) => (
            <GateRow key={b.id} book={b} onFile={file} busy={busy} />
          ))}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-hairline bg-surface-raised px-4 py-3">
          <button
            type="button"
            onClick={() => { navigate('/scan-back'); setClosed(true) }}
            className="min-h-11 rounded-lg bg-primary-soft px-4 py-2 text-[0.82em] font-semibold text-primary-on-soft hover:underline"
          >
            {t('scanBack.viewAll', { count })}
          </button>
          <button
            type="button"
            onClick={dismiss}
            className="min-h-11 rounded-lg px-3 py-2 text-[0.82em] text-muted-foreground hover:bg-surface-tinted hover:text-foreground"
          >
            {t('scanBack.gate.later')}
          </button>
        </div>
      </DialogContent>
    </DialogRoot>
  )
}
