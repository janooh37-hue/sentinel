/** One stranded record: ref, subject, age, and a drop target that files it. */
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Upload } from 'lucide-react'

import type { BookRead } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ScanBackThumb } from './ScanBackThumb'
import { ageDays } from './useScanBack'

export function ScanBackUploadZone({
  onFile, busy, compact = false,
}: {
  onFile: (file: File) => void
  busy: boolean
  compact?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  const take = (file: File | undefined): void => {
    if (file && !busy) onFile(file)
  }

  return (
    <section className={cn(
      'rounded-lg border border-border bg-surface p-3',
      !compact && 'sm:grid sm:grid-cols-[1fr_auto] sm:items-center sm:gap-x-4',
      compact && 'rounded-none border-x-0 border-t-0 p-3',
    )}>
      <p className={cn('font-semibold text-foreground', compact ? 'text-[0.76em]' : 'text-[0.86em]')}>
        {t('scanBack.autoDropTitle')}
      </p>
      <p className={cn('mt-0.5 text-muted-foreground', compact ? 'text-[0.7em]' : 'text-[0.76em]')}>
        {t('scanBack.autoDropHint')}
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => { e.preventDefault(); setOver(true) }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer.files[0]) }}
        className={cn(
          'mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-border-strong bg-surface-raised px-3 py-2.5 text-[0.74em] text-muted-foreground transition-colors',
          'hover:border-info hover:bg-info-soft hover:text-info focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40',
          over && 'border-info bg-info-soft text-info',
          compact ? 'mt-2 py-2 text-[0.71em]' : 'min-h-11 sm:col-start-2 sm:row-span-2 sm:row-start-1 sm:mt-0',
        )}
      >
        <Upload className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
        {t('scanBack.drop')}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp"
        className="hidden"
        onChange={(e) => { take(e.target.files?.[0]); e.target.value = '' }}
      />
    </section>
  )
}

export function ScanBackRow({
  book, onFile, busy,
}: {
  book: BookRead
  onFile: (bookId: number, ref: string, f: File) => Promise<void>
  busy: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  const days = ageDays(book.created_at)
  const ref = book.ref_number ?? `#${book.id}`

  const take = (f: File | undefined): void => {
    if (f && !busy) void onFile(book.id, ref, f)
  }

  return (
    <article className="mb-2 flex items-start gap-3 rounded-lg border border-hairline bg-surface p-3 sm:items-center sm:gap-4">
      <ScanBackThumb book={book} className="w-20 sm:w-32" />
      <div className="grid min-w-0 flex-1 gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(10rem,36%)] sm:items-center sm:gap-x-4">
        <div className="flex flex-wrap items-center gap-2">
          <span dir="ltr" className="font-mono text-xs font-semibold [overflow-wrap:anywhere]">
            {ref}
          </span>
          <span className="text-[0.74em] text-muted-foreground">
            {t('scanBack.age', { count: days })}
          </span>
        </div>
        <p dir="auto" className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
          {book.subject}
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setOver(true) }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer.files[0]) }}
          className={cn(
            'flex min-h-11 items-center justify-center gap-2 rounded-md border border-dashed border-border-strong bg-surface-raised px-3 py-2.5 text-xs text-muted-foreground transition-colors sm:col-start-2 sm:row-span-2 sm:row-start-1',
            'hover:border-info hover:bg-info-soft hover:text-info focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40',
            over && 'border-info bg-info-soft text-info',
          )}
        >
          <Upload className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
          {t('scanBack.drop')}
        </button>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp"
        className="hidden"
        onChange={(e) => { take(e.target.files?.[0]); e.target.value = '' }}
      />
    </article>
  )
}
