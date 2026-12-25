import { useEffect } from 'react'
import { useBlocker } from 'react-router-dom'

/** Browser or phone Back closes the open form, with its question, instead of changing the page under it. */
export function BackCloses({ onBack }: { onBack(): void }): null {
  const blocker = useBlocker(({ historyAction }) => historyAction === 'POP')
  useEffect(() => {
    if (blocker.state !== 'blocked') return
    blocker.reset()
    onBack()
  }, [blocker, onBack])
  return null
}
