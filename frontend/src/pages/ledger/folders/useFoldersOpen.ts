import { useState } from 'react'

import { useAuth } from '@/lib/authContext'

const storageKey = (account: number): string => `gssg.ledger.folders.${account}`

function stored(account: number | undefined): boolean {
  try { return account !== undefined && localStorage.getItem(storageKey(account)) === 'true' } catch { return false }
}

/**
 * Whether the folders are open, kept per account on this device. The desk owns it, because
 * the drawer and the wide rail are mounted together and must agree when the width changes.
 * `active` is the folder or filter in use. Following one opens the section.
 */
export function useFoldersOpen(active: string | null): [boolean, (open: boolean) => void] {
  const { user } = useAuth()
  const account = user?.id
  const [open, setOpen] = useState(() => stored(account) || active !== null)
  const [seen, setSeen] = useState({ account, active })
  if (seen.account !== account || seen.active !== active) {
    setSeen({ account, active })
    if (active) setOpen(true)
    else if (seen.account !== account) setOpen(stored(account))
  }
  return [open, next => {
    setOpen(next)
    try { if (account !== undefined) localStorage.setItem(storageKey(account), String(next)) } catch { /* Kept for this visit only. */ }
  }]
}
