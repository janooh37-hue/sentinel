import { useState } from 'react'

/** One person's unsaved edit; `undefined` is none. */
export interface Draft<T> {
  value: T | undefined
  set: (next: T | undefined | ((current: T | undefined) => T | undefined)) => void
}

export interface Drafts<T> {
  of: (id: number) => Draft<T>
  /** Everyone with an unsaved edit. */
  ids: number[]
  clear: () => void
}

/** Unsaved edits by person, so that looking at someone else in between keeps them. */
export function useDrafts<T>(): Drafts<T> {
  const [drafts, setDrafts] = useState<ReadonlyMap<number, T>>(new Map())
  return {
    ids: [...drafts.keys()],
    clear: () => setDrafts(new Map()),
    of: (id) => ({
      value: drafts.get(id),
      set: (next) => setDrafts((current) => {
        const value = typeof next === 'function'
          ? (next as (current: T | undefined) => T | undefined)(current.get(id))
          : next
        const changed = new Map(current)
        if (value === undefined) changed.delete(id)
        else changed.set(id, value)
        return changed
      }),
    }),
  }
}
