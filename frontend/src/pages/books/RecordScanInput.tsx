import { useState, type Ref } from 'react'
import { useTranslation } from 'react-i18next'

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import type { BookRead } from '@/lib/api'
import { bidi } from '@/lib/bidi'
import type { AddScan } from './useAddScan'

/** Mounted only for authorized scan operators. Key by record, revision and
 * state so a pending choice can never apply to the next paper in the queue. */
export function RecordScanInput({ book, inputRef, scan }: {
  book: BookRead
  inputRef: Ref<HTMLInputElement>
  scan: AddScan
}): React.JSX.Element {
  const { t } = useTranslation()
  const [file, setFile] = useState<File | null>(null)
  const state = book.approval_state
  const ref = book.ref_number

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="application/pdf,image/*"
        className="hidden"
        aria-label={t(state === 'awaiting_scan' ? 'books.pane.scanSignedCopy' : 'books.pane.upload')}
        disabled={scan.busy}
        onChange={(event) => {
          const picked = event.target.files?.[0]
          event.target.value = ''
          if (!picked) return
          if (state === 'awaiting_scan') void scan.fileSignedCopy(picked, ref)
          else if (state === 'none' || state === 'pending') {
            if (book.versions?.length) setFile(picked)
            else void scan.fileToCurrent(picked, ref)
          } else void scan.submit(picked)
        }}
      />
      <AlertDialog open={file !== null} onOpenChange={(open) => { if (!open) setFile(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('books.pane.signedCopyTitle')}</AlertDialogTitle>
            <bdi className="break-words text-sm font-medium">{file?.name}</bdi>
            <AlertDialogDescription>{t('books.pane.signedCopyBody', { ref: bidi(ref) })}</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="mt-5 flex flex-col gap-2">
            <Button type="button" disabled={scan.busy} onClick={() => {
              if (file) void scan.fileToCurrent(file, ref)
              setFile(null)
            }}>
              {t('books.pane.justAttach')}
            </Button>
            <Button type="button" variant="outline" disabled={scan.busy} onClick={() => {
              if (file) void scan.fileSignedCopy(file, ref)
              setFile(null)
            }}>
              {t('books.pane.approveSignedCopy')}
            </Button>
            <AlertDialogCancel className="border-transparent" onClick={() => setFile(null)}>
              {t('common.cancel')}
            </AlertDialogCancel>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
