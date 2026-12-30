import { multipart, request, requestFile } from '@/lib/api'
import type { components } from '@/lib/api.types'

type Schema = components['schemas']
export type PostPerson = Schema['PostPerson']
export type PostFile = Schema['PostFile']
export type PostLink = Schema['PostLink']
export type PostRow = Schema['PostRow']
// These responses serialize defaults even when OpenAPI marks those properties
// optional. The list keeps the generated row type; detail is the full projection.
export type PostMessage = Required<Schema['PostMessage']>
export type PostDetail = PostMessage & Omit<Required<Schema['PostDetail']>, keyof PostMessage | 'history' | 'permissions' | 'reply'> & {
  history: PostMessage[]
  permissions: Required<Schema['PostPermissions']>
  reply: Required<Schema['PostReplyAudience']>
}
export type PostTrack = Schema['PostTrack']
export type PostDraft = Schema['PostDraft']
export type PostPermit = Schema['PostPermit']
export type PostWarning = Schema['PostWarning']

const base = '/book-post'
const drafts = `${base}/drafts`
const context = (via?: number) => (via ? `?via=${via}` : '')

export const postApi = {
  people: () => request<Schema['RecipientCandidateRead'][]>('GET', `${base}/people`),
  detail: (id: number) => request<PostDetail>('GET', `${base}/${id}`),
  open: (id: number) => request<PostDetail>('POST', `${base}/${id}/open`),
  sourceOf: (id: number) => request<Schema['PostSource']>('GET', `${base}/source/${id}`),
  source: (id: number) => request<void>('POST', `${base}/source/${id}/open`),
  save: (id: number | null, draft: PostDraft) =>
    id === null ? request<PostDetail>('POST', drafts, draft) : request<PostDetail>('PUT', `${drafts}/${id}`, draft),
  upload(id: number, revision: number, file: File) {
    const form = new FormData()
    form.append('file', file)
    return multipart<PostFile>(`${drafts}/${id}/files?revision=${revision}`, form)
  },
  remove: (id: number, revision: number, fileId: number) =>
    request<void>('DELETE', `${drafts}/${id}/files/${fileId}?revision=${revision}`),
  discard: (id: number, revision: number) => request<void>('DELETE', `${drafts}/${id}?revision=${revision}`),
  check: (id: number) => request<PostWarning[]>('GET', `${drafts}/${id}/check`),
  send: (id: number, revision: number, permits: PostPermit[]) =>
    request<PostDetail>('POST', `${drafts}/${id}/send`, { revision, permits }),
  done: (id: number, value: boolean) => request<void>('POST', `${base}/${id}/done`, { value }),
  recall: (id: number, userIds: number[]) => request<void>('POST', `${base}/${id}/recall`, { user_ids: userIds }),
  file: async (id: number, fileId: number, via?: number, signal?: AbortSignal) =>
    (await requestFile(`${base}/${id}/files/${fileId}${context(via)}`, 'attachment', { signal })).blob,
  openRecord: (id: number, bookId: number, via?: number) =>
    request<void>('POST', `${base}/${id}/records/${bookId}/open${context(via)}`),
  openPaper: (id: number, bookId: number, versionId: number, via?: number) =>
    request<number>('POST', `${base}/${id}/paper/${bookId}/${versionId}/open${context(via)}`),
  paperPage: async (id: number, bookId: number, versionId: number, page: number, via?: number) =>
    (await requestFile(`${base}/${id}/paper/${bookId}/${versionId}/${page}${context(via)}`, 'page.png')).blob,
}
