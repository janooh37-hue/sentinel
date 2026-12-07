/**
 * Shared query + toggle mutation for filing a record into personal/team folders.
 * Reused by `BookFolderMenu` (BooksRoutingDesk) and `FileInFolderDialog`.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { api } from '@/lib/api'
import { toast } from '@/lib/toast'
import { toastFolderError } from '@/pages/ledger/useBookFolders'

export function useBookFolderFiling(bookId: number | null, enabled: boolean) {
  const { t } = useTranslation()
  const qc = useQueryClient()

  const folders = useQuery({
    queryKey: ['books', 'folders', bookId],
    queryFn: () => api.listBookFolders(bookId!),
    enabled: enabled && bookId !== null,
  })

  const filing = useMutation({
    mutationFn: ({ id, hasBook }: { id: number; hasBook: boolean }) =>
      hasBook ? api.removeBookFromFolder(bookId!, id) : api.addBookToFolder(bookId!, id),
    onSuccess: async (_result, { hasBook }) => {
      toast.success(t(hasBook ? 'ledger.booksDesk.folders.unfiled' : 'ledger.booksDesk.folders.filed'))
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['books', 'folders'] }),
        qc.invalidateQueries({ queryKey: ['books', 'routing'] }),
      ])
    },
    onError: (error) => toastFolderError(t, error, 'ledger.booksDesk.folders.fileError'),
  })

  return { folders, filing }
}
