import type { Page } from '@/lib/pageNav'

import { LedgerOutlookShell } from './outlook/LedgerOutlookShell'

interface EmailPageProps {
  onNavigate?: (page: Page, id?: string) => void
}

/** `/ledger/email` — the Outlook-style email mailbox. */
export function EmailPage({ onNavigate }: EmailPageProps = {}): React.JSX.Element {
  return <LedgerOutlookShell onNavigate={onNavigate} />
}
