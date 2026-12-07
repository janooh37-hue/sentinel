import { useTranslation } from 'react-i18next'

import type { BookRead } from '@/lib/api'
import {
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogRoot,
  DialogTitle,
} from '@/components/ui/dialog'
import { RecordThreadSection } from './RecordThreadSection'

interface Props {
  book: BookRead
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function LinkedRecordsDialog({ book, open, onOpenChange }: Props): React.JSX.Element | null {
  const { t } = useTranslation()
  if (book.access_scope !== 'full') return null
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      {open ? (
        <DialogContent className="!inset-x-0 !bottom-0 !top-auto max-w-none !translate-x-0 !translate-y-0 rounded-b-none md:!inset-x-auto md:!start-1/2 md:!bottom-auto md:!top-1/2 md:max-w-xl md:!-translate-x-1/2 md:!-translate-y-1/2 rtl:md:!translate-x-1/2 md:rounded-b-2xl">
          <DialogHeader>
            <DialogTitle>{t('books.thread.linkedTitle')}</DialogTitle>
            <DialogDescription>
              <bdi dir="ltr" className="font-mono tabular-nums">{book.ref_number}</bdi>
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] overflow-y-auto">
            <RecordThreadSection book={book} variant="dialog" />
          </div>
        </DialogContent>
      ) : null}
    </DialogRoot>
  )
}
