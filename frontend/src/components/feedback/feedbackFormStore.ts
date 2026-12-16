/**
 * Opens the shell's Feedback form from anywhere (account menu, nav drawer, My
 * feedback) without threading a callback through the chrome. `FeedbackFormHost`
 * is the one reader. Each open bumps `seq`, which the host uses as the form's
 * key so a new open always starts empty; nothing is kept in browser storage.
 */
import { useSyncExternalStore } from 'react'

import type { FeedbackKind } from '@/lib/feedback'

export interface FeedbackFormState {
  seq: number
  kind: FeedbackKind
  open: boolean
}

let state: FeedbackFormState = { seq: 0, kind: 'problem', open: false }
const listeners = new Set<() => void>()

function emit(next: FeedbackFormState): void {
  state = next
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function openFeedbackForm(kind: FeedbackKind): void {
  emit({ seq: state.seq + 1, kind, open: true })
}

export function closeFeedbackForm(): void {
  if (state.open) emit({ ...state, open: false })
}

export function useFeedbackFormState(): FeedbackFormState {
  return useSyncExternalStore(subscribe, () => state)
}
