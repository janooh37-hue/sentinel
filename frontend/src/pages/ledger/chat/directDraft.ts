import { skipToken, type QueryClient } from '@tanstack/react-query'

import { ApiError } from '@/lib/api'

import { type Chat, type ChatDraft, type DraftContent, type DraftToken, directApi, directRoot } from './directApi'

export const pendingDirectKey = (userId: number) => ['direct-pending', userId] as const

export const directDraftKey = (userId: number, threadId: number) => [...directRoot(userId), 'draft', threadId] as const

export function draftContent(draft: ChatDraft | null): DraftContent {
  return { body: draft?.body ?? '', book_ids: draft?.records.map(record => record.book_id) ?? [] }
}

interface DraftState {
  edit: DraftContent | null
  picked: Chat['ChatRecord'][]
  error: unknown
  saving: boolean
  action: 'send' | 'file' | 'reload' | null
  retrySend: boolean
}

/** Keep only pending writers in the session cache. No message content goes to disk. */
export class DirectDraftWriter {
  static forThread(cache: QueryClient, userId: number, threadId: number) {
    return cache.getQueryData<DirectDraftWriter>([...pendingDirectKey(userId), threadId])
      ?? new DirectDraftWriter(cache, userId, threadId)
  }

  private readonly listeners = new Set<() => void>()
  private readonly cache: QueryClient
  private readonly userId: number
  private readonly threadId: number
  private state: DraftState = { edit: null, picked: [], error: null, saving: false, action: null, retrySend: false }
  private release?: () => void
  private disposed = false
  private base: ChatDraft | null | undefined
  private timer: number | undefined
  private inFlight: Promise<ChatDraft | null> | null = null
  private attemptedSend: DraftToken | null = null

  private constructor(cache: QueryClient, userId: number, threadId: number) {
    this.cache = cache
    this.userId = userId
    this.threadId = threadId
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  readonly snapshot = () => this.state

  private retain() {
    const queries = this.cache.getQueryCache()
    const pending = queries.build(this.cache, {
      queryKey: [...pendingDirectKey(this.userId), this.threadId],
      queryFn: skipToken,
      initialData: () => this,
      gcTime: Infinity,
    })
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    const unsubscribe = queries.subscribe(event => {
      if (event.type === 'removed' && event.query === pending) {
        // Sign-out clears the session cache. Never flush into the next login.
        this.disposed = true
        window.clearTimeout(this.timer)
        unsubscribe()
        window.removeEventListener('beforeunload', warn)
      }
    })
    this.release = () => {
      unsubscribe()
      window.removeEventListener('beforeunload', warn)
      queries.remove(pending)
      this.release = undefined
    }
  }

  private update(parts: Partial<DraftState>) {
    if (this.disposed) return
    this.state = { ...this.state, ...parts }
    const { edit, saving, action, retrySend } = this.state
    if (edit || saving || action || retrySend) {
      if (!this.release) {
        // Retry against the revision edited, not a newer draft fetched on remount.
        this.base = this.cache.getQueryData<ChatDraft | null>(directDraftKey(this.userId, this.threadId)) ?? null
        this.retain()
      }
    } else {
      this.base = undefined
      this.release?.()
    }
    if (!edit && this.state.picked.length) this.state.picked = []
    for (const listener of this.listeners) listener()
  }

  private schedule() {
    window.clearTimeout(this.timer)
    this.timer = window.setTimeout(this.flush, 450)
  }

  edit(content: DraftContent, record?: Chat['ChatRecord']) {
    const picked = this.state.picked
    this.update({ edit: content, picked: record ? [...picked.filter(item => item.book_id !== record.book_id), record] : picked })
    if (!this.state.error) this.schedule()
  }

  readonly flush = () => {
    window.clearTimeout(this.timer)
    if (!this.disposed && this.state.edit && !this.state.error && !this.state.action) void this.save().catch(() => {})
  }

  private writeCache(draft: ChatDraft | null) {
    const key = directDraftKey(this.userId, this.threadId)
    if (this.disposed) return
    this.base = draft
    // A GET started on remount may still contain the pre-write revision.
    void this.cache.cancelQueries({ queryKey: key, exact: true })
    this.cache.setQueryData(key, draft)
    void this.cache.invalidateQueries({ queryKey: [...directRoot(this.userId), 'list'] })
  }

  private async save(force = false): Promise<ChatDraft | null> {
    window.clearTimeout(this.timer)
    while (this.inFlight) await this.inFlight
    if (this.disposed) return null
    const content = this.state.edit
    const saved = this.base ?? null
    if (!force && !content) return saved
    if (content && !force && !saved && !content.body.trim() && !content.book_ids.length) {
      this.update({ edit: null })
      return null
    }
    if (content && saved && !saved.hidden_records) {
      const same = content.body === saved.body && content.book_ids.length === saved.records.length
        && content.book_ids.every((id, index) => id === saved.records[index].book_id)
      if (same) {
        this.update({ edit: null })
        return saved
      }
    }
    if (saved && !content) return saved
    this.update({ saving: true })
    this.inFlight = directApi.save(this.threadId, this.userId, saved, content ?? draftContent(null))
    try {
      const draft = await this.inFlight
      this.writeCache(draft)
      if (this.state.edit === content) this.update({ edit: null })
      return draft
    } catch (error) {
      this.update({ error })
      throw error
    } finally {
      this.inFlight = null
      this.update({ saving: false })
      if (!this.disposed && this.state.edit && !this.state.error && !this.state.action) this.schedule()
    }
  }

  async reload() {
    if (this.state.action) return
    this.update({ action: 'reload', error: null })
    try {
      const draft = await directApi.draft(this.threadId)
      this.writeCache(draft)
      this.update({ edit: null })
    } catch (error) {
      this.update({ error })
    } finally {
      this.update({ action: null })
    }
  }

  retrySave() {
    this.update({ error: null })
    this.flush()
  }

  async withFiles(write: (draft: ChatDraft) => Promise<void>) {
    if (this.state.action || this.attemptedSend) return
    this.update({ action: 'file', error: null })
    try {
      const draft = await this.save(true)
      if (draft && !this.disposed) await write(draft)
    } catch (error) {
      this.update({ error })
    } finally {
      this.update({ action: null })
    }
  }

  async attach(files: File[]) {
    await this.withFiles(async draft => {
      for (const file of files) {
        if (this.disposed) return
        draft = await directApi.upload(this.threadId, draft, file)
        this.writeCache(draft)
      }
    })
  }

  async remove(fileId: number) {
    await this.withFiles(async draft => {
      this.writeCache(await directApi.removeFile(this.threadId, draft, fileId))
    })
  }

  async send(): Promise<boolean> {
    if (this.state.action) return false
    this.update({ action: 'send', error: null })
    try {
      const draft = this.attemptedSend ?? await this.save(true)
      if (!draft || this.disposed) return false
      this.attemptedSend = { id: draft.id, revision: draft.revision }
      await directApi.send(this.threadId, this.attemptedSend)
      this.attemptedSend = null
      this.writeCache(null)
      this.update({ edit: null, retrySend: false })
      void this.cache.invalidateQueries({ queryKey: [...directRoot(this.userId), 'messages', this.threadId] })
      return true
    } catch (error) {
      const uncertain = !!this.attemptedSend && (!(error instanceof ApiError) || error.status >= 500)
      if (!uncertain) this.attemptedSend = null
      this.update({ error, retrySend: uncertain })
      return false
    } finally {
      this.update({ action: null })
    }
  }
}
