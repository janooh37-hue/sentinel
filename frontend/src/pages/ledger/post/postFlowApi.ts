import { useQuery } from '@tanstack/react-query'
import i18n from 'i18next'
import type { PreviewFile } from '@/components/ledger/UnifiedPreview'
import { apiErrorMessage, ApiError, multipart, request } from '@/lib/api'
import type { components } from '@/lib/api.types'
import { postApi, type PostDetail, type PostDraft, type PostFile, type PostWarning } from './postApi'

type Schema = components['schemas']
export type PostLevel = NonNullable<PostDraft['level']>
export type PostPriority = NonNullable<PostDraft['priority']>
export type PostRouteRequest = Schema['PostRouteRequest']
export type PostRoutePreview = Schema['PostRoutePreview']
export type PostRouteVersion = Schema['PostRouteVersion']
export type PostFlowAction = Schema['PostFlowAction']
export type PostReshare = Schema['PostReshare']
export type PostFlowException = Schema['PostFlowException']

const flow = '/book-post/flow'
const files = '/book-post/files'

type PostFileEvent = Schema['LedgerFileEventRead']
export type PostPreviewFile = PreviewFile & { id: string }

export function postPreviewFile(file: PostFile, postId: number, via?: number, audit = true): PostPreviewFile {
  const base = `${files}/${postId}/${file.id}`
  const context = via === undefined ? '' : `?via=${via}`
  return {
    id: `file:${postId}:${file.id}`,
    name: file.name,
    size: file.size,
    load: (signal?: AbortSignal) => postApi.file(postId, file.id, via, signal),
    previewPath: `${base}/preview${context}`,
    onEvent: audit ? (action) => request<void>('POST', `${base}/event${context}`, { action }) : undefined,
  }
}

export const postFlowApi = {
  route: (draft: PostRouteRequest, signal?: AbortSignal) =>
    request<Schema['PostRoutePreview']>('POST', `${flow}/route`, draft, signal),
  edit: (id: number, draft: PostDraft) => request<PostDetail>('PUT', `${flow}/${id}/edit`, draft),
  upload(id: number, revision: number, file: File) {
    const form = new FormData()
    form.append('file', file)
    return multipart<PostFile>(`${flow}/${id}/files?revision=${revision}`, form)
  },
  remove: (id: number, revision: number, fileId: number) =>
    request<void>('DELETE', `${flow}/${id}/files/${fileId}?revision=${revision}`),
  reshare: (id: number, revision: number, source: PostReshare) =>
    request<PostFile>('POST', `${flow}/${id}/reshare?revision=${revision}`, source),
  check: (id: number) => request<PostWarning[]>('GET', `${flow}/${id}/check`),
  act: (id: number, action: PostFlowAction) => request<PostDetail | undefined>('POST', `${flow}/${id}/actions`, action),
  exceptions: (signal?: AbortSignal) =>
    request<PostFlowException[]>('GET', `${flow}/exceptions`, undefined, signal),
  audit: (signal?: AbortSignal) => request<Schema['PostFlowAudit'][]>('GET', `${flow}/audit`, undefined, signal),
  fileEvents: (id: number, offset: number, limit: number, signal?: AbortSignal) =>
    request<PostFileEvent[]>('GET', `${files}/${id}/events?offset=${offset}&limit=${limit}`, undefined, signal),
}

export function usePostRoute(userId: number | undefined, route: PostRouteRequest, enabled: boolean) {
  return useQuery({
    queryKey: ['book-post-route', userId, route],
    queryFn: ({ signal }) => postFlowApi.route(route, signal),
    enabled,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
}

export const POST_REVIEW_REASON_LIMIT = 2000

export function postFlowError(error: unknown): string {
  if (error instanceof ApiError) {
    const key = `ledger.routingCompose.errors.${error.code}`
    if (i18n.exists(key)) return i18n.t(key)
  }
  return apiErrorMessage(error)
}
