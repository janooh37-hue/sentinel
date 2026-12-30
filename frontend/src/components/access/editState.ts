import { useEffect } from 'react'

/** What an editor would lose if it closed now. */
export type EditState = 'clean' | 'unsaved' | 'saving'

/** Tells the page, which asks before it closes the editor. */
export function useReportEditState(state: EditState, onEditState: (state: EditState) => void): void {
  useEffect(() => {
    onEditState(state)
    return () => onEditState('clean')
  }, [onEditState, state])
}
