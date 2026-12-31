import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { BookText, ChevronRight, FileText, Lock, Paperclip } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'

import { DocumentState } from '@/components/books/DocumentState'
import { documentErrorKind } from '@/components/books/documentError'
import { Button } from '@/components/ui/button'
import { apiErrorMessage } from '@/lib/api'
import {
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { inferSourceDir } from '@/lib/bodyDirection'
import { formatBytes } from '@/lib/fileTypes'
import { postApi, type PostFile, type PostLink, type PostMessage } from './postApi'
import { PostFilePreview } from './PostFilePreview'
import { postPreviewFile, type PostPreviewFile } from './postFlowApi'

import PostReaderPaperCanvas from './PostReaderPaperCanvas'

interface MessageContext {
  postId: number
  contextId?: number
}

interface PaperContext extends MessageContext {
  bookId: number
  versionId: number
}

export function PostReaderContent({
  message,
  contextId,
  nested,
}: {
  message: PostMessage
  contextId?: number
  nested?: boolean
}): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  const Heading = nested ? 'h4' : 'h3'
  // The reader shows the delivered Record itself, not a link to it, unless it was recalled.
  const sent = nested || message.revoked ? null : message.record?.book_id ?? null
  const links = sent === null ? message.links : message.links.filter((link) => link.book_id !== sent)
  if (sent !== null && !message.body_html && !message.files.length && !links.length) return <></>

  return (
    <div className="space-y-5">
      {(sent === null || message.body_html) && <PostReaderBody html={message.body_html} />}
      {message.files.length > 0 && <PostReaderFiles files={message.files} postId={message.id} contextId={contextId} nested={nested} />}
      {links.length > 0 && (
        <section>
          <Heading className="mb-2 text-sm font-semibold">{t('linkedBooks')}</Heading>
          <ul className="divide-y divide-hairline border-y border-hairline">
            {links.map((link, index) => (
              <LinkedBook
                key={`${link.book_id}:${link.version_id}:${index}`}
                link={link}
                postId={message.id}
                contextId={contextId}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

export function PostReaderBody({ html }: { html: string }): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  return html ? (
    <div
      dir={inferSourceDir(html)}
      className="max-w-[72ch] overflow-x-auto text-start text-base leading-relaxed wrap-anywhere [&_a]:text-primary-text [&_a]:underline [&_blockquote]:my-3 [&_blockquote]:border-s-2 [&_blockquote]:border-border [&_blockquote]:ps-4 [&_h1]:text-xl [&_h2]:text-lg [&_h3]:text-base [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_img]:max-w-full [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:ps-6 [&_p+p]:mt-3 [&_pre]:whitespace-pre-wrap [&_ul]:my-2 [&_ul]:list-disc [&_ul]:ps-6"
      // Both live messages and authorized versions use the server sanitizer.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  ) : <p className="text-sm text-muted-foreground">{t('noBody')}</p>
}

export function PostReaderFiles({ files, postId, contextId, nested }: MessageContext & {
  files: PostFile[]
  nested?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<{ files: PostPreviewFile[]; selected: string } | null>(null)
  const Heading = nested ? 'h4' : 'h3'
  return (
    <section>
      <Heading className="mb-1.5 text-sm font-semibold">{t('ledger.post.read.attachments')}</Heading>
      <ul className="grid gap-x-4 border-t border-hairline @[40rem]:grid-cols-2">
        {files.map((file) => (
          <li key={file.id} className="min-w-0 border-b border-hairline">
            <button
              type="button"
              className="flex min-h-11 w-full min-w-0 items-center gap-2.5 rounded-md py-2 pe-2 text-start text-sm hover:bg-surface-tinted active:bg-surface-tinted"
              aria-label={t('ledger.routingCompose.filePreview.open', { name: file.name })}
              onClick={() => setPreview({
                files: files.map((item) => postPreviewFile(item, postId, contextId)),
                selected: `file:${postId}:${file.id}`,
              })}
            >
              <Paperclip className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1">
                <bdi className="block font-medium wrap-anywhere">{file.name}</bdi>
                <bdi dir="ltr" className="block text-xs text-muted-foreground tabular-nums">{formatBytes(file.size)}</bdi>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
      {preview && <PostFilePreview {...preview} onClose={() => setPreview(null)} />}
    </section>
  )
}

function LinkedBook({ link, postId, contextId }: MessageContext & { link: PostLink }): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  if (
    link.access === 'restricted' ||
    link.book_id === null ||
    (link.access === 'limited' && link.version_id === null)
  ) {
    return (
      <li className="flex min-h-[44px] items-center gap-2 px-2 py-2 text-sm text-muted-foreground">
        <Lock className="size-4 shrink-0" aria-hidden="true" />
        {t('restricted')}
      </li>
    )
  }

  return (
    <li className="flex min-h-[44px] flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2 py-1.5">
      <div className="flex min-w-0 flex-1 basis-52 items-center gap-2">
        <BookText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 [overflow-wrap:anywhere]">
          {link.subject && (
            <div className="text-sm font-medium">
              <bdi>{link.subject}</bdi>
            </div>
          )}
          {link.ref && (
            <bdi dir="ltr" className="font-mono text-xs text-muted-foreground tabular-nums">
              {link.ref}
            </bdi>
          )}
        </div>
      </div>
      {link.access === 'full' ? (
        <OpenRecord postId={postId} bookId={link.book_id} contextId={contextId} />
      ) : (
        link.version_id !== null && (
          <LimitedPaper postId={postId} contextId={contextId} bookId={link.book_id} versionId={link.version_id} />
        )
      )}
    </li>
  )
}

function OpenRecord({ postId, bookId, contextId }: MessageContext & { bookId: number }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const request = useMutation({ mutationFn: () => postApi.openRecord(postId, bookId, contextId) })
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="min-h-11"
        disabled={request.isPending}
        onClick={() =>
          request.mutate(undefined, {
            onSuccess: () => {
              void navigate(`/books/${bookId}`)
            },
          })
        }
      >
        {t('ledger.post.read.openInRecords')}
      </Button>
      {request.isError && (
        <p role="alert" className="text-sm text-destructive-text">
          {apiErrorMessage(request.error)}
        </p>
      )}
    </>
  )
}

function LimitedPaper(context: PaperContext): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  const [open, setOpen] = useState(false)

  return (
    <DialogRoot open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" size="sm" variant="ghost" className="min-h-[44px]">
          <FileText className="size-4 shrink-0" aria-hidden="true" />
          {t('viewPdf')}
        </Button>
      </DialogTrigger>
      <DialogContent className="h-[84dvh] max-w-4xl print:hidden">
        <DialogHeader className="pe-16">
          <DialogTitle>{t('pdfTitle')}</DialogTitle>
          <DialogDescription>{t('pdfViewOnly')}</DialogDescription>
        </DialogHeader>
        {open && <LimitedPaperBody {...context} />}
      </DialogContent>
    </DialogRoot>
  )
}

function LimitedPaperBody({ postId, contextId, bookId, versionId }: PaperContext): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  const paper = useQuery({
    queryKey: ['book-post', 'paper', postId, bookId, versionId, contextId],
    queryFn: () => postApi.openPaper(postId, bookId, versionId, contextId),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  const loading = <DocumentState kind="loading" />
  let preview: React.JSX.Element
  if (paper.isPending || paper.isFetching) {
    preview = loading
  } else if (paper.isError) {
    const kind = documentErrorKind(paper.error)
    preview = (
      <DocumentState
        kind={kind}
        title={t(kind === 'forbidden' ? 'restricted' : 'pdfError')}
        body=""
        onRetry={
          kind === 'error'
            ? () => {
                void paper.refetch()
              }
            : undefined
        }
      />
    )
  } else {
    preview = (
      <PostReaderPaperCanvas
        pages={paper.data}
        postId={postId}
        bookId={bookId}
        versionId={versionId}
        contextId={contextId}
      />
    )
  }

  return (
    <div role="region" aria-label={t('pdfTitle')} className="flex min-h-0 flex-1 flex-col bg-surface-raised p-3">
      {preview}
    </div>
  )
}
