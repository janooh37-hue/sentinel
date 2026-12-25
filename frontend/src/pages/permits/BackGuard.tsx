import { useEffect, useEffectEvent } from 'react'
import { useBeforeUnload, useBlocker } from 'react-router-dom'

/** Holds Back, and a reload too when there is something to lose. While it is saving, Back
 *  does nothing. */
export function BackGuard({
  unsaved,
  saving,
  released,
  onBack,
}: {
  unsaved: boolean
  saving: boolean
  released: React.RefObject<boolean>
  onBack: (go: () => void, stay: () => void) => void
}): null {
  const blocker = useBlocker(() => !released.current)
  const held = useEffectEvent(() => {
    if (blocker.state !== 'blocked') return
    if (saving) blocker.reset()
    else onBack(blocker.proceed, blocker.reset)
  })
  useEffect(() => {
    if (blocker.state === 'blocked') held()
  }, [blocker.state])
  useBeforeUnload((event) => {
    if ((unsaved || saving) && !released.current) event.preventDefault()
  })
  return null
}
