import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogRoot,
  DialogTitle,
} from '@/components/ui/dialog'
import { useBookFolderFiling } from './useBookFolderFiling'

interface Props {
  bookId: number
  bookRef?: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function FileInFolderDialog({ bookId, bookRef, open, onOpenChange }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const { folders, filing } = useBookFolderFiling(bookId, open)

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      {open ? (
        <DialogContent className="!inset-x-0 !bottom-0 !top-auto max-w-none !translate-x-0 !translate-y-0 rounded-b-none md:!inset-x-auto md:!start-1/2 md:!bottom-auto md:!top-1/2 md:max-w-md md:!-translate-x-1/2 md:!-translate-y-1/2 rtl:md:!translate-x-1/2 md:rounded-b-2xl">
          <DialogHeader>
            <DialogTitle>{t('books.record.fileInFolderTitle')}</DialogTitle>
            {bookRef ? (
              <DialogDescription>
                <bdi dir="ltr" className="font-mono tabular-nums">{bookRef}</bdi>
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <div className="max-h-[60vh] overflow-y-auto p-4">
            {folders.isPending ? (
              <p className="py-4 text-center text-[0.82em] text-muted-foreground">
                {t('common.loading')}
              </p>
            ) : folders.isError ? (
              <div className="flex flex-col items-center gap-2 py-4 text-center">
                <p role="alert" className="text-[0.82em] text-destructive">
                  {t('ledger.booksDesk.folders.loadError')}
                </p>
                <Button type="button" variant="outline" size="sm" onClick={() => void folders.refetch()}>
                  {t('ledger.booksDesk.retry')}
                </Button>
              </div>
            ) : !folders.data?.length ? (
              <p className="py-4 text-center text-[0.82em] text-muted-foreground">
                {t('ledger.booksDesk.folders.createFirst')}
              </p>
            ) : (
              <div className="space-y-3">
                {[false, true].map((team) => {
                  const group = folders.data.filter((folder) => folder.team === team)
                  if (group.length === 0) return null
                  return (
                    <fieldset key={String(team)}>
                      <legend className="mb-1.5 text-xs font-medium text-muted-foreground">
                        {t(team ? 'ledger.booksDesk.folders.team' : 'ledger.booksDesk.folders.personal')}
                      </legend>
                      <div className="divide-y divide-hairline overflow-hidden rounded-lg border border-hairline bg-background">
                        {group.map((folder) => (
                          <label
                            key={folder.id}
                            className="flex min-h-11 cursor-pointer items-center gap-2.5 px-3 py-2 text-[0.85em] transition-colors hover:bg-surface-tinted"
                          >
                            <input
                              type="checkbox"
                              checked={Boolean(folder.has_book)}
                              disabled={filing.isPending}
                              onChange={() => filing.mutate({ id: folder.id, hasBook: Boolean(folder.has_book) })}
                              className="h-4 w-4 shrink-0 accent-primary"
                            />
                            <bdi className="min-w-0 break-words text-foreground">{folder.name}</bdi>
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  )
                })}
              </div>
            )}
          </div>
        </DialogContent>
      ) : null}
    </DialogRoot>
  )
}
