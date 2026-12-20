import { ApiError, multipart, request, requestFile } from '@/lib/api'
import type { components } from '@/lib/api.types'

export type Chat = components['schemas']
export type ChatPerson = Chat['ChatPerson']
export type ChatDraft = Chat['ChatDraft']
export type DraftContent = Pick<Chat['ChatDraftWrite'], 'body' | 'book_ids'>
export type DraftToken = Pick<ChatDraft, 'id' | 'revision'>
export type FileAction = Chat['ChatFileEventWrite']['action']
export const directLabel = 'ledger.chat.'
export const directRoot = (userId: number | undefined) => ['ld-chat', userId] as const

const base = '/book-post/chat'
const draftPath = (threadId: number) => `${base}/${threadId}/draft`
const filePath = (threadId: number, fileId: number) => `${base}/${threadId}/files/${fileId}`
const version = (draft: DraftToken) => `draft_id=${draft.id}&revision=${draft.revision}`
function query(path: string, params: Record<string, string | number | boolean | null>) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== '') search.set(key, String(value))
  }
  return `${path}?${search}`
}

export const directApi = {
  list: (q: string, unreadOnly: boolean, offset: number, signal?: AbortSignal) =>
    request<Chat['ChatList']>('GET', query(base, { q, unread_only: unreadOnly, offset }), undefined, signal),
  unread: (signal?: AbortSignal) => request<Chat['ChatUnread']>('GET', `${base}/unread`, undefined, signal),
  start: (recipientId: number) => request<Chat['ChatStarted']>('POST', `${base}/start`, { recipient_id: recipientId }),
  messages: (id: number, before: number | null, signal?: AbortSignal) =>
    request<Chat['ChatTranscript']>('GET', query(`${base}/${id}/messages`, { before }), undefined, signal),
  read: (id: number, through: number) => request<void>('POST', `${base}/${id}/read`, { through }),
  draft: (id: number, signal?: AbortSignal) => request<ChatDraft | null>('GET', draftPath(id), undefined, signal),
  save: (id: number, userId: number, draft: DraftToken | null, content: DraftContent) =>
    request<ChatDraft>('PUT', draftPath(id), {
      ...content,
      account_id: userId,
      draft_id: draft?.id ?? null,
      revision: draft?.revision ?? 0,
    }),
  upload(id: number, draft: DraftToken, file: File) {
    const form = new FormData()
    form.append('file', file)
    return multipart<ChatDraft>(`${draftPath(id)}/files?${version(draft)}`, form)
  },
  removeFile: (id: number, draft: DraftToken, fileId: number) =>
    request<ChatDraft>('DELETE', `${draftPath(id)}/files/${fileId}?${version(draft)}`),
  send: (id: number, draft: DraftToken) =>
    request<void>('POST', `${base}/${id}/send`, { draft_id: draft.id, revision: draft.revision }),
  records: (id: number, q: string, offset: number, signal?: AbortSignal) =>
    request<Chat['ChatRecordList']>('GET', query(`${base}/${id}/records`, { q, offset }), undefined, signal),
  openRecord: (id: number, messageId: number, bookId: number, signal?: AbortSignal) =>
    request<Chat['ChatRecord']>('GET', `${base}/${id}/messages/${messageId}/records/${bookId}`, undefined, signal),
  file: async (id: number, fileId: number, name: string, signal?: AbortSignal) =>
    (await requestFile(filePath(id, fileId), name, { signal })).blob,
  previewPath: (id: number, fileId: number) => `/book-post/files/direct/${id}/${fileId}/preview`,
  fileEvent: (id: number, fileId: number, action: FileAction) =>
    request<void>('POST', `${filePath(id, fileId)}/event`, { action }),
  fileEvents: (id: number, fileId: number, offset: number, signal?: AbortSignal) =>
    request<Chat['ChatFileEvents']>('GET', query(`${filePath(id, fileId)}/events`, { offset }), undefined, signal),
  oversight: (filters: ChatOversightFilters, offset: number, signal?: AbortSignal) =>
    request<Chat['ChatOversightList']>('GET', query(`${base}/oversight`, { ...filters, offset }), undefined, signal),
  inspect: (id: number, before?: number) =>
    request<Chat['ChatOversightTranscript']>('POST', `${base}/oversight/${id}/open`, { before }),
  inspectRecord: (id: number, messageId: number, bookId: number, signal?: AbortSignal) =>
    request<Chat['ChatRecord']>('POST', `${base}/oversight/${id}/messages/${messageId}/records/${bookId}`, {}, signal),
  inspectFile: async (id: number, fileId: number, name: string, action: FileAction, signal?: AbortSignal) =>
    (await requestFile(`${base}/oversight/${id}/files/${fileId}`, name, { body: { action }, signal })).blob,
  oversightPreview: (id: number, fileId: number) => `/book-post/files/oversight/${id}/${fileId}/preview`,
  audit: (q: string, offset: number, signal?: AbortSignal) =>
    request<Chat['ChatAuditList']>('GET', query(`${base}/oversight/audit`, { q, offset }), undefined, signal),
}

export interface ChatOversightFilters {
  q: string
  sender: string
  recipient: string
  start: string
  end: string
}

export function directErrorKey(error: unknown): string {
  if (error instanceof ApiError) {
    if (['POST_FILE_LIMIT', 'POST_FILE_SIZE', 'POST_FILE_TYPE'].includes(error.code)) {
      return `ledger.post.errors.${error.code}`
    }
    switch (error.code) {
      case 'CHAT_RECIPIENT': return directLabel + 'noSend'
      case 'CHAT_DRAFT_CHANGED': return directLabel + 'draftConflict'
      case 'CHAT_RECORD_RESTRICTED': return directLabel + 'restrictedRecord'
      case 'CHAT_EMPTY': return directLabel + 'emptyMessage'
    }
    if (error.status === 404) return directLabel + 'unavailable'
    if (error.status === 401 || error.status === 403) return directLabel + 'denied'
  }
  return directLabel + 'failed'
}
