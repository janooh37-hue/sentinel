import { useCallback, useRef, useState } from 'react'

import type { BookRead } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { postApi, type PostDetail, type PostFile, type PostLink, type PostPerson, type PostRow } from './postApi'
import { postFlowApi, postFlowError, type PostLevel, type PostPriority, type PostReshare } from './postFlowApi'

export const POST_SUBJECT_LIMIT = 512
export const POST_BODY_LIMIT = 100_000
export const POST_PEOPLE_LIMIT = 100
export const POST_DEPARTMENT_LIMIT = 30
export const POST_BOOK_LIMIT = 20
export const POST_FILE_LIMIT = 20
export const POST_FILE_MIB = 20
const POST_FILE_BYTES = POST_FILE_MIB * 1024 * 1024
const FILE_EXTENSIONS = [
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'txt',
  'csv',
  'jpg',
  'jpeg',
  'png',
  'webp',
]
export const POST_FILE_ACCEPT = FILE_EXTENSIONS.map((extension) => `.${extension}`).join(',')

const HTML_TAGS = {
  p: true,
  br: true,
  strong: true,
  b: true,
  i: true,
  em: true,
  u: true,
  ul: true,
  ol: true,
  li: true,
  div: true,
  blockquote: true,
}
const OMIT_SUBTREES = {
  script: true,
  style: true,
  template: true,
  noscript: true,
  iframe: true,
  object: true,
  embed: true,
}

function safePostComposeHtml(html: string): string {
  if (!html) return ''
  // Template contents are inert. Rebuild using known elements and text nodes;
  // no attributes or foreign-namespace content can reach the live editor.
  const template = document.createElement('template')
  template.innerHTML = html
  const output = document.createElement('div')
  function append(node: Node, target: HTMLElement): void {
    if (node.nodeType === Node.TEXT_NODE) {
      target.append(node.textContent ?? '')
    } else if (node instanceof Element && node.namespaceURI === 'http://www.w3.org/1999/xhtml') {
      const tag = node.localName
      if (Object.hasOwn(OMIT_SUBTREES, tag)) return
      const container = Object.hasOwn(HTML_TAGS, tag) ? document.createElement(tag) : target
      node.childNodes.forEach((child) => append(child, container))
      if (container !== target) target.append(container)
    }
  }
  template.content.childNodes.forEach((child) => append(child, output))
  return hasPostComposeText(output.textContent ?? '') ? output.innerHTML : ''
}

export function hasPostComposeText(text: string): boolean {
  return text.replace(/[\u200B\uFEFF]/g, '').trim().length > 0
}

export function postComposeName(person: PostPerson, language: string): string {
  return pickEmployeeName({ name_en: person.name, name_ar: person.name_ar }, language)
}

export function bookToPostLink(book: BookRead): PostLink {
  return {
    book_id: book.id,
    version_id: book.selected_version_id ?? null,
    ref: book.ref_number,
    subject: book.subject,
    access: 'full',
  }
}

interface Fields {
  subject: string
  bodyHtml: string
  department: string | null
  departments: string[]
  level: PostLevel
  priority: PostPriority
  recipients: PostPerson[]
  books: PostLink[]
}

interface PendingFile {
  key: number
  file: File
}

export interface ShareablePostFile {
  source: PostReshare
  file: PostFile
}

interface Workspace {
  fields: Fields
  savedFields: Fields
  post: Pick<PostDetail, 'id' | 'revision' | 'links'> | null
  files: PostFile[]
  uploads: PendingFile[]
  reshares: ShareablePostFile[]
  removals: number[]
}

interface DraftInit {
  draft: PostDetail | null
  source: PostDetail | null
  kind: PostRow['kind']
  book: BookRead | null
  me: number | undefined
  department: string | null
  people: PostPerson[]
  reviewing: boolean
}

interface DraftError {
  key: 'bodyTooLong' | 'removeUnavailable' | 'saveFailed' | 'uploadFailed' | 'removeFailed'
  detail?: string
  name?: string
}

export function postHasUnavailableBook(books: PostLink[]): boolean {
  return books.some((link) => link.book_id === null || link.access !== 'full')
}

function initialWorkspace({ draft, source, kind, book, me, department, people }: DraftInit): Workspace {
  let recipients = draft?.target_recipients ?? []
  let departments = draft?.departments ?? []
  if (!draft && source && (kind === 'reply' || kind === 'reply_all')) {
    const participants = new Map([...people, ...source.recipients, source.sender].map((person) => [person.id, person]))
    if (kind === 'reply_all') {
      recipients = source.reply.recipient_ids.flatMap((id) => {
        const person = participants.get(id)
        return person && id !== me ? [person] : []
      })
      departments = source.reply.departments
    } else {
      const recipient = source.sender.id === me ? source.reply.recipient_ids[0] : source.sender.id
      const person = participants.get(recipient)
      recipients = person && recipient !== me ? [person] : []
    }
  }
  const existing = draft?.links ?? []
  const books = book?.access_scope === 'full' && book.deleted_at === null && existing.length < POST_BOOK_LIMIT
    && !existing.some(item => item.book_id === book.id) ? [...existing, bookToPostLink(book)] : existing
  const level = draft?.level ?? source?.level ?? 'general'
  const fields = {
    // A linked legacy post's subject can be the book's own confidential
    // metadata. Leave the outgoing subject for the sender to fill in.
    subject:
      draft?.subject ??
      (source?.links.length === 0 && !(kind === 'forward' && source.kind.startsWith('reply'))
        ? source.subject.slice(0, POST_SUBJECT_LIMIT)
        : ''),
    bodyHtml: safePostComposeHtml(draft?.body_html ?? ''),
    department: draft?.department ?? department,
    departments,
    level,
    priority: draft?.priority ?? 'normal',
    recipients,
    books,
  }
  return {
    fields,
    savedFields: draft && books !== existing ? { ...fields, books: existing } : fields,
    post: draft,
    files: draft?.files ?? [],
    uploads: [],
    reshares: [],
    removals: [],
  }
}

function unsaved(state: Workspace): boolean {
  return state.fields !== state.savedFields || state.uploads.length > 0 || state.reshares.length > 0 || state.removals.length > 0
}

export function usePostComposeDraft(init: DraftInit, onSaved: (id: number) => void) {
  const kind = init.draft?.kind ?? init.kind
  const { reviewing } = init
  const keepsUnavailableBooks = reviewing || init.draft?.state === 'returned'
  const parentId = init.draft ? init.draft.parent_id : kind === 'new' ? null : (init.source?.id ?? null)
  const [workspace, setWorkspace] = useState(() => initialWorkspace({ ...init, kind }))
  const latest = useRef(workspace)
  const running = useRef<Promise<boolean> | null>(null)
  const nextFileKey = useRef(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<DraftError | null>(null)

  const update = useCallback((change: (previous: Workspace) => Workspace): void => {
    const next = change(latest.current)
    latest.current = next
    setWorkspace(next)
  }, [])

  function edit(change: Partial<Fields>): void {
    setError(null)
    update((previous) => ({ ...previous, fields: { ...previous.fields, ...change } }))
  }

  function checkFileRoom(count: number, bytes: number): 'fileCount' | 'fileSize' | null {
    const { files, removals, uploads, reshares } = latest.current
    for (const file of files) {
      if (removals.includes(file.id)) continue
      count++
      bytes += file.size
    }
    if (count + uploads.length + reshares.length > POST_FILE_LIMIT) return 'fileCount'
    for (const { file } of uploads) bytes += file.size
    for (const { file } of reshares) bytes += file.size
    return bytes > POST_FILE_BYTES ? 'fileSize' : null
  }

  function addFiles(list: FileList): { key: 'fileType' | 'fileCount' | 'fileSize'; name?: string } | null {
    let bytes = 0
    for (let index = 0; index < list.length; index += 1) {
      const file = list[index]
      const dot = file.name.lastIndexOf('.')
      if (dot < 0 || !FILE_EXTENSIONS.includes(file.name.slice(dot + 1).toLowerCase()))
        return { key: 'fileType', name: file.name }
      bytes += file.size
    }
    const failure = checkFileRoom(list.length, bytes)
    if (failure) return { key: failure }
    setError(null)
    update((previous) => ({
      ...previous,
      uploads: [...previous.uploads, ...Array.from(list, (file) => ({ key: ++nextFileKey.current, file }))],
    }))
    return null
  }

  function addReshare(entry: ShareablePostFile): 'fileCount' | 'fileSize' | null {
    const failure = checkFileRoom(1, entry.file.size)
    if (failure) return failure
    setError(null)
    update((previous) => ({ ...previous, reshares: [...previous.reshares, entry] }))
    return null
  }

  function removeReshare(entry: ShareablePostFile): void {
    setError(null)
    update((previous) => ({ ...previous, reshares: previous.reshares.filter((item) => item !== entry) }))
  }

  function removeFile(id: number): void {
    setError(null)
    update((previous) => ({ ...previous, removals: [...previous.removals, id] }))
  }

  function undoRemoveFile(id: number): void {
    setError(null)
    update((previous) => ({ ...previous, removals: previous.removals.filter((entry) => entry !== id) }))
  }

  function removeUpload(key: number): void {
    setError(null)
    update((previous) => ({ ...previous, uploads: previous.uploads.filter((upload) => upload.key !== key) }))
  }

  const persist = useCallback(
    (create = false): Promise<boolean> => {
      if (running.current) return running.current
      const snapshot = latest.current
      if (!unsaved(snapshot) && !(create && snapshot.post === null)) return Promise.resolve(true)

      setSaving(true)
      setError(null)
      const task = (async (): Promise<boolean> => {
        const { fields, uploads, reshares, removals } = snapshot
        let post = snapshot.post
        let changed = false
        let operation: DraftError = { key: 'saveFailed' }
        try {
          if (fields !== snapshot.savedFields || post === null) {
            if (!keepsUnavailableBooks && postHasUnavailableBook(fields.books)) {
              setError({ key: 'removeUnavailable' })
              return false
            }
            const html = safePostComposeHtml(fields.bodyHtml)
            if (html.length > POST_BODY_LIMIT) {
              setError({ key: 'bodyTooLong' })
              return false
            }
            const payload = {
              subject: fields.subject.trim(),
              body_html: html,
              department: fields.department,
              departments: fields.departments,
              level: fields.level,
              priority: fields.priority,
              recipient_ids: fields.recipients.map(({ id }) => id),
              book_ids: fields.books.flatMap(({ book_id }) => (book_id === null ? [] : [book_id])),
              kind,
              parent_id: parentId,
              revision: post?.revision ?? 0,
            }
            const saved = reviewing && post
              ? await postFlowApi.edit(post.id, payload)
              : await postApi.save(post?.id ?? null, payload)
            post = saved
            changed = true
            // Keep newer edits made while the request was pending. Only the
            // exact snapshot acknowledged by the server is marked saved.
            update((previous) => ({ ...previous, savedFields: fields, post: saved, files: saved.files }))
          }
          for (const id of removals) {
            operation = { key: 'removeFailed', name: snapshot.files.find((file) => file.id === id)?.name }
            const remove = reviewing ? postFlowApi.remove : postApi.remove
            await remove(post.id, post.revision, id)
            changed = true
            const next: NonNullable<Workspace['post']> = { ...post, revision: post.revision + 1 }
            post = next
            update((previous) => ({
              ...previous,
              post: next,
              files: previous.files.filter((file) => file.id !== id),
              removals: previous.removals.filter((entry) => entry !== id),
            }))
          }
          for (const { key, file } of uploads) {
            operation = { key: 'uploadFailed', name: file.name }
            const upload = reviewing ? postFlowApi.upload : postApi.upload
            const saved = await upload(post.id, post.revision, file)
            changed = true
            const next: NonNullable<Workspace['post']> = { ...post, revision: post.revision + 1 }
            post = next
            update((previous) => ({
              ...previous,
              post: next,
              files: [...previous.files, saved],
              uploads: previous.uploads.filter((entry) => entry.key !== key),
            }))
          }
          for (const entry of reshares) {
            operation = { key: 'uploadFailed', name: entry.file.name }
            const saved = await postFlowApi.reshare(post.id, post.revision, entry.source)
            changed = true
            const next: NonNullable<Workspace['post']> = { ...post, revision: post.revision + 1 }
            post = next
            update((previous) => ({
              ...previous,
              post: next,
              files: [...previous.files, saved],
              reshares: previous.reshares.filter((item) => item !== entry),
            }))
          }
          return true
        } catch (cause) {
          setError({ ...operation, detail: postFlowError(cause) })
          return false
        } finally {
          if (changed && post !== null) onSaved(post.id)
        }
      })().finally(() => {
        running.current = null
        setSaving(false)
      })
      running.current = task
      return task
    },
    [keepsUnavailableBooks, kind, onSaved, parentId, reviewing, update],
  )

  // A foreground action may arrive during autosave. Join it before writing
  // anything that the in-flight snapshot didn't contain.
  async function flush(create = false): Promise<boolean> {
    if (running.current && !(await running.current)) return false
    return persist(create)
  }

  function adoptRevision(expected: number, revision: number): void {
    const { post } = latest.current
    if (post?.revision !== expected || revision <= expected) return
    update((previous) => ({ ...previous, post: { ...post, revision } }))
  }

  const hasPendingWork = useCallback(() => unsaved(latest.current) || running.current !== null, [])
  return {
    ...workspace,
    dirty: unsaved(workspace),
    saving,
    error,
    kind,
    parentId,
    latest,
    edit,
    addFiles,
    addReshare,
    removeReshare,
    removeFile,
    undoRemoveFile,
    removeUpload,
    adoptRevision,
    persist,
    flush,
    hasPendingWork,
  }
}
