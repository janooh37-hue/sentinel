import { useEffect, useState } from 'react'

import { ACTIVITY_KEY } from '@/lib/useLockState'

const ICON_VERSION = 'wordmark-1'
const VERSION_KEY = 'gssg.home-screen-icon-version'
type NoticeState = 'fresh' | 'pending' | 'hidden'

function initialNoticeState(): NoticeState {
  const { userAgent, platform, maxTouchPoints, standalone } = navigator as Navigator & { standalone?: boolean }
  const isIOS = /iPhone|iPad|iPod/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1)
  if (!isIOS || !(standalone === true || window.matchMedia('(display-mode: standalone)').matches)) return 'hidden'

  try {
    const version = localStorage.getItem(VERSION_KEY)
    if (version === ICON_VERSION) return 'hidden'
    // iOS doesn't expose the installed icon. Prior signed-in activity in this
    // install is a proxy for a legacy icon; a fresh install has no such data.
    if (version !== null || localStorage.getItem(ACTIVITY_KEY) !== null) return 'pending'
    return 'fresh'
  } catch {
    return 'hidden'
  }
}

function recordCurrentVersion(): void {
  try {
    localStorage.setItem(VERSION_KEY, ICON_VERSION)
  } catch {
    // The notice can still be dismissed for this launch if storage is blocked.
  }
}

export function useHomeScreenIconNotice(): (() => void) | null {
  // Read at shell startup, before sign-in or the idle lock records new activity.
  const [state, setState] = useState(initialNoticeState)
  useEffect(() => {
    if (state === 'fresh') recordCurrentVersion()
  }, [state])

  if (state !== 'pending') return null
  return () => {
    recordCurrentVersion()
    setState('hidden')
  }
}
