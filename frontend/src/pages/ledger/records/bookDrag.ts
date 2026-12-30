import type { DragEvent } from 'react'

import { BOOK_DRAG_TYPE } from '../useBookFolders'

/** Carry the book id and show a compact chip under the pointer, not the whole wide row. */
export function startBookDrag(event: DragEvent<HTMLElement>, id: number, ref: string, subject: string, dir: 'ltr' | 'rtl'): void {
  event.dataTransfer.setData(BOOK_DRAG_TYPE, String(id))
  event.dataTransfer.effectAllowed = 'copy'
  const chip = document.createElement('div')
  chip.dir = dir
  chip.className = 'fixed -top-96 start-0 flex max-w-72 items-center gap-2 rounded-md border border-border bg-surface-raised px-3 py-2 text-sm text-foreground shadow-lg'
  const refLabel = document.createElement('bdi')
  refLabel.dir = 'ltr'
  refLabel.className = 'shrink-0 font-mono text-xs text-muted-foreground'
  refLabel.textContent = ref
  const subjectLabel = document.createElement('span')
  subjectLabel.dir = 'auto'
  subjectLabel.className = 'min-w-0 truncate'
  subjectLabel.textContent = subject
  chip.append(refLabel, subjectLabel)
  document.body.append(chip)
  // Hold the chip by its start edge, so in Arabic the pointer sits on its right.
  event.dataTransfer.setDragImage(chip, dir === 'rtl' ? chip.offsetWidth - 14 : 14, 14)
  requestAnimationFrame(() => chip.remove())
}
