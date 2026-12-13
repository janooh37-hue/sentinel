import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router-dom'
import { cn } from '@/lib/utils'

function reveal(link: Element | null) {
  link?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
}

function moveFocus(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const link = event.target
  if (!(link instanceof HTMLAnchorElement)) return
  const rtl = link.closest('[dir]')?.getAttribute('dir') === 'rtl'
  let next: Element | null
  switch (event.key) {
    case 'Home': next = event.currentTarget.firstElementChild; break
    case 'End': next = event.currentTarget.lastElementChild; break
    case 'ArrowLeft': next = rtl ? link.nextElementSibling : link.previousElementSibling; break
    case 'ArrowRight': next = rtl ? link.previousElementSibling : link.nextElementSibling; break
    default: return
  }
  event.preventDefault()
  if (next instanceof HTMLAnchorElement) next.focus({ preventScroll: true })
}

/** Route links, not a tablist: arrow keys move focus, Enter follows the link. */
export function StockNavigation({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  const nav = useRef<HTMLElement>(null)
  const { pathname, search } = useLocation()
  const { i18n } = useTranslation()
  useLayoutEffect(() => {
    reveal(nav.current?.querySelector('[aria-current="page"]') ?? null)
  }, [pathname, search, i18n.language, className])

  return (
    <nav ref={nav} aria-label={label} onFocus={event => reveal(event.target)} onKeyDown={moveFocus}
      className={cn(`flex shrink-0 scroll-px-3 gap-1 overflow-x-auto border-b bg-surface px-3 [scrollbar-width:thin] sm:px-6
        [&>a]:inline-flex [&>a]:min-h-11 [&>a]:shrink-0 [&>a]:items-center [&>a]:whitespace-nowrap [&>a]:px-3
        [&>a]:text-sm [&>a]:font-medium [&>a]:text-muted-foreground [&>a:hover]:text-foreground [&>a:focus-visible]:outline-offset-[-3px]
        [&>a[aria-current]]:bg-primary-soft [&>a[aria-current]]:font-semibold [&>a[aria-current]]:text-primary-text`,
        className)}>
      {children}
    </nav>
  )
}
