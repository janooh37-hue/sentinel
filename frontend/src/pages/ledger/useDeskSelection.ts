import { useState } from 'react'

export interface DeskSelection {
  active: boolean
  ids: number[]
  toggle: (id: number) => void
  start: () => void
  stop: () => void
}

export function useDeskSelection(place: string): DeskSelection {
  const [selection, setSelection] = useState<{ place: string; ids: number[] } | null>(null)
  if (selection && selection.place !== place) setSelection(null)
  const ids = selection?.place === place ? selection.ids : []
  function toggle(id: number) {
    setSelection({ place, ids: ids.includes(id) ? ids.filter(n => n !== id) : [...ids, id] })
  }
  return { active: selection?.place === place, ids, toggle, start: () => setSelection({ place, ids: [] }), stop: () => setSelection(null) }
}
