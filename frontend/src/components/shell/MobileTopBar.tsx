import { useContext } from 'react'
import { Menu, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { AccountMenu } from '@/components/shell/AccountMenu'
import { BrandWordmark } from '@/components/shell/BrandWordmark'
import { NavBellPopover } from '@/components/shell/NavBellPopover'
import { AuthContext } from '@/lib/authContext'
import { useCapabilities } from '@/lib/useCapabilities'
import { scopedRoleOf } from '@/lib/scopedRole'

interface MobileTopBarProps {
  onBurger: () => void
  /** Receives the menu button, so the drawer can hand focus back to it by reference (see NavDrawer). */
  menuButtonRef?: React.Ref<HTMLButtonElement>
  onLock: () => void
  onOpenSettings?: () => void
  onSignOut?: () => void
  onSearch?: () => void
}

export function MobileTopBar({
  onBurger,
  onLock,
  menuButtonRef,
  onOpenSettings,
  onSignOut,
  onSearch,
}: MobileTopBarProps): React.JSX.Element {
  const { t } = useTranslation()
  const user = useContext(AuthContext)?.user ?? null
  const scoped = scopedRoleOf(user) !== null
  const { has } = useCapabilities()
  return (
    <header
      data-mobile-topbar
      // `relative`: the account / notifications panels are positioned against this header (see headerPopover.ts).
      // Inline padding clears the notch in landscape; env() insets are physical, so the larger one is used on
      // both sides, which keeps the bar symmetric and direction-agnostic.
      // Vertical padding: 0.25rem of breathing room above and below the 44px controls, on top of the status-bar
      // / notch inset. The phone popover height cap (headerPopover.ts) mirrors this arithmetic: change both together.
      // At high zoom, compress gaps first, then give search its own 44px row.
      // Reserve it outside the bar so the popover anchor and height cap stay in sync.
      // No `md:hidden`: App renders this bar from a px query (useIsMobile, 767px), and `md` is 48rem, which moves with
      // the BROWSER's default font size (576px at 12px): the bar must not hide itself on the strength of another breakpoint.
      className={`relative flex shrink-0 items-center gap-2 border-b border-border/80 bg-background px-[max(0.75rem,var(--safe-left),var(--safe-right))] pb-1 pt-[calc(var(--safe-top)+0.25rem)] text-foreground max-[288px]:gap-0 max-[288px]:px-[max(0.25rem,var(--safe-left),var(--safe-right))] [&>div>div>button]:text-foreground [&>div>div>button:hover]:bg-surface-tinted [&>div>div>button]:active:scale-95 [&>div>div>button]:transition-transform [&>div>div>button]:motion-reduce:transform-none ${onSearch ? 'max-[200px]:mb-[44px]' : ''}`}
    >
      {/* Targets are 44 CSS px, not rem: they must stay 44px at any text size, and three rem-scaled targets
          (66px at Aa24, 88px at 200% root text) pushed the avatar off a 320px screen. */}
      <button
        ref={menuButtonRef}
        type="button"
        onClick={onBurger}
        aria-label={t('nav.menu')}
        className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-foreground hover:bg-surface-tinted active:scale-95 transition-transform motion-reduce:transform-none"
      >
        <Menu className="h-[24px] w-[24px]" strokeWidth={1.8} aria-hidden />
      </button>
      {/* The theme-aware wordmark scales whole and hides below a 72px container. */}
      <div className="@container flex min-w-0 flex-1 items-center">
        <BrandWordmark tone="surface" className="hidden w-[124px] @[72px]:block" />
      </div>
      {/* Bell and avatar triggers are real 44px targets with no padding of their own (their padding is rem and
          would grow the box at large text) and `leading-none`, so the bell glyph's line box (1.05em of a 32px
          root is taller than 44px) cannot stretch the header and break the popover height cap's arithmetic. The
          direct-child selector (wrapper div > button) leaves the buttons inside their panels alone, and the
          desktop TopNav does not render this bar. */}
      {onSearch && (
        <button
          type="button"
          onClick={onSearch}
          aria-label={t('palette.open')}
          className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1 rounded-lg text-foreground hover:bg-surface-tinted active:scale-95 transition-transform motion-reduce:transform-none max-[200px]:absolute max-[200px]:inset-x-0 max-[200px]:top-full max-[200px]:z-10 max-[200px]:rounded-none max-[200px]:border-b max-[200px]:bg-background"
        >
          <Search className="h-[22px] w-[22px]" strokeWidth={1.8} aria-hidden />
          <span className="hidden text-sm max-[200px]:inline">{t('common.search')}</span>
        </button>
      )}
      <div className="flex shrink-0 items-center gap-1.5 max-[288px]:gap-0 [&>div>button]:flex [&>div>button]:min-h-[44px] [&>div>button]:min-w-[44px] [&>div>button]:items-center [&>div>button]:justify-center [&>div>button]:p-0 [&>div>button]:leading-none">
        {scopedRoleOf(user) !== 'inmate_reporter' ? <NavBellPopover phone /> : null}
        <AccountMenu
          phone
          onLock={onLock}
          onOpenSettings={!scoped && has('settings.view') ? onOpenSettings : undefined}
          onSignOut={onSignOut}
        />
      </div>
    </header>
  )
}
