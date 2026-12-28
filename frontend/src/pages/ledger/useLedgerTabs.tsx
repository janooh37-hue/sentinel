import type { ReactNode } from 'react'

import { BOOKS_LEDGER_CAP, EMAIL_CAP } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'

import { LedgerTabs } from './LedgerTabs'

/** The Books Ledger / Email switcher, or null for a person who has only one of them. */
export function useLedgerTabs(): ReactNode {
  const { has } = useCapabilities()
  return has(BOOKS_LEDGER_CAP) && has(EMAIL_CAP) ? <LedgerTabs /> : null
}
