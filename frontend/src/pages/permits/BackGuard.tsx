import { useEffect } from 'react'
import { useBeforeUnload, useBlocker } from 'react-router-dom'

/** Holds Back and a reload while a dialog has something to lose. While it is saving, Back does nothing. */
export function BackGuard({
  saving,
  released,
  onBack,
}: {
  saving: boolean
  released: React.RefObject<boolean>
  onBack: (go: () => void, stay: () => void) => void
}): null {
  const blocker = useBlocker(() => !released.current)
  useEffect(() => {
    if (blocker.state !== 'blocked') return
    if (saving) blocker.reset()
    else onBack(blocker.proceed, blocker.reset)
  }, [blocker, onBack, saving])
  useBeforeUnload((event) => {
    if (!released.current) event.preventDefault()
  })
  return null
}
