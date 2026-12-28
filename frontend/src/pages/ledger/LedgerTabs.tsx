import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { NavLink, useLocation } from 'react-router-dom'

const TABS = [
  { to: '/ledger', key: 'books' },
  { to: '/ledger/email', key: 'email' },
] as const

const SWITCHED = { ledgerTab: true }

export function LedgerTabs(): React.JSX.Element {
  const { t } = useTranslation()
  const { state } = useLocation()
  const navRef = useRef<HTMLElement>(null)
  // Each page mounts its own switcher, so the pressed link unmounts: hand focus to its twin.
  const switched = (state as Partial<typeof SWITCHED> | null)?.ledgerTab === true
  useEffect(() => {
    if (switched) navRef.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus()
  }, [switched])
  return (
    <nav ref={navRef} aria-label={t('nav.ledger')} className="flex w-full shrink-0 gap-1 rounded-lg bg-rail-2 p-1">
      {TABS.map(({ to, key }) => (
        <NavLink
          key={to}
          to={to}
          end
          state={SWITCHED}
          className="flex min-h-9 min-w-0 flex-1 items-center justify-center rounded-md px-2 text-center text-xs text-rail-text hover:bg-rail hover:text-white focus-visible:outline-white! aria-[current=page]:bg-rail-3 aria-[current=page]:font-semibold aria-[current=page]:text-white aria-[current=page]:ring-1 aria-[current=page]:ring-rail-faint/50 pointer-coarse:min-h-11"
        >
          {t(`ledger.tabs.${key}`)}
        </NavLink>
      ))}
    </nav>
  )
}
