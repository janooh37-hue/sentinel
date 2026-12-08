import { useTranslation } from 'react-i18next'

import {
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogRoot,
  DialogTitle,
} from '@/components/ui/dialog'
import { RecordRecipientsPanel } from './RecordRecipientsPanel'

interface Props {
  bookId: number
  bookRef: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function TrackDeliveryDialog({ bookId, bookRef, open, onOpenChange }: Props): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      {open ? (
        <DialogContent className="!inset-x-0 !bottom-0 !top-auto max-w-none !translate-x-0 !translate-y-0 rounded-b-none md:!inset-x-auto md:!start-1/2 md:!bottom-auto md:!top-1/2 md:max-w-xl md:!-translate-x-1/2 md:!-translate-y-1/2 rtl:md:!translate-x-1/2 md:rounded-b-2xl">
          <DialogHeader>
            <DialogTitle>{t('books.send.trackDeliveryTitle')}</DialogTitle>
            {bookRef ? (
              <DialogDescription>
                <bdi dir="ltr" className="font-mono tabular-nums">{bookRef}</bdi>
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <div className="max-h-[60vh] overflow-y-auto">
            <RecordRecipientsPanel bookId={bookId} bookRef={bookRef} variant="dialog" />
          </div>
        </DialogContent>
      ) : null}
    </DialogRoot>
  )
}
