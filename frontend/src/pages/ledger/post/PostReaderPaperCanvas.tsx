import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { DocumentState } from '@/components/books/DocumentState'
import { documentErrorKind } from '@/components/books/documentError'
import { ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { postApi } from './postApi'

interface Props {
  pages: number
  postId: number
  bookId: number
  versionId: number
  contextId?: number
}

export default function PostReaderPaperCanvas({ pages, postId, bookId, versionId, contextId }: Props) {
  const { t } = useTranslation()
  const [page, setPage] = useState(1)
  const paper = useQuery({
    queryKey: ['book-post', 'page', postId, bookId, versionId, contextId, page],
    queryFn: () => postApi.paperPage(postId, bookId, versionId, page, contextId),
    gcTime: 0,
    retry: false,
  })
  return (
    <>
      {pages > 1 && (
        <div className="flex items-center justify-center gap-3 pb-2 text-sm">
          <Button variant="ghost" disabled={page === 1} onClick={() => setPage(page - 1)}>
            {t('common.previous')}
          </Button>
          <bdi dir="ltr" aria-live="polite" className="tabular-nums">
            {page} / {pages}
          </bdi>
          <Button variant="ghost" disabled={page === pages} onClick={() => setPage(page + 1)}>
            {t('common.next')}
          </Button>
        </div>
      )}
      <div key={page} tabIndex={0} className="min-h-0 flex-1 overflow-auto overscroll-contain print:hidden">
        {paper.isError ? (
          (paper.error instanceof ApiError && paper.error.status === 404) ||
          documentErrorKind(paper.error) === 'forbidden' ? (
            <DocumentState kind="forbidden" title={t('ledger.post.read.restricted')} body="" />
          ) : (
            <DocumentState
              kind="error"
              title={t('ledger.post.read.pdfError')}
              body=""
              onRetry={() => {
                void paper.refetch()
              }}
            />
          )
        ) : paper.isPending ? (
          <DocumentState kind="loading" />
        ) : (
          <Preview blob={paper.data} label={t('ledger.post.read.pdfTitle')} />
        )}
      </div>
    </>
  )
}

function Preview({ blob, label }: { blob: Blob; label: string }) {
  const image = useRef<HTMLImageElement>(null)
  useEffect(() => {
    const url = URL.createObjectURL(blob)
    if (image.current) image.current.src = url
    return () => URL.revokeObjectURL(url)
  }, [blob])
  return (
    <img
      ref={image}
      alt={label}
      draggable={false}
      onContextMenu={(event) => event.preventDefault()}
      className="mx-auto w-full max-w-3xl select-none"
    />
  )
}
