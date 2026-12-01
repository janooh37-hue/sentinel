/**
 * Dialog — a general modal built on @radix-ui/react-dialog (same dep as Sheet /
 * AlertDialog). For non-confirmation modals that own their own body chrome
 * (e.g. the Ledger rules editor). Portals to body, so it escapes any
 * overflow/transform ancestor (see the floating-ui-portal-pattern memo).
 *
 * API mirrors shadcn/ui Dialog:
 *   <Dialog open onOpenChange>
 *     <DialogContent>
 *       <DialogHeader><DialogTitle/><DialogDescription/></DialogHeader>
 *       …body…
 *     </DialogContent>
 *   </Dialog>
 */

import * as Dialog from '@radix-ui/react-dialog'
import * as React from 'react'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { useVisualViewportInset } from '@/lib/useVisualViewportInset'

import { cn } from '@/lib/utils'

export function DialogRoot(
  props: React.ComponentPropsWithoutRef<typeof Dialog.Root>,
): React.JSX.Element {
  return <Dialog.Root {...props} />
}

export function DialogTrigger(
  props: React.ComponentPropsWithoutRef<typeof Dialog.Trigger>,
): React.JSX.Element {
  return <Dialog.Trigger {...props} />
}

export function DialogClose(
  props: React.ComponentPropsWithoutRef<typeof Dialog.Close>,
): React.JSX.Element {
  return <Dialog.Close {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof Dialog.Overlay>): React.JSX.Element {
  return (
    <Dialog.Overlay
      className={cn(
        'fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px]',
        'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:duration-200',
        'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:duration-150',
        'motion-reduce:animate-none',
        className,
      )}
      {...props}
    />
  )
}

export function DialogContent({
  className,
  children,
  /** Hide the built-in top-end close button (the modal supplies its own). */
  hideClose = false,
  keyboardPosition = 'center',
  returnFocusRef,
  onOpenAutoFocus,
  onCloseAutoFocus,
  style,
  ...props
}: React.ComponentPropsWithoutRef<typeof Dialog.Content> & {
  hideClose?: boolean
  /** How the dialog repositions when the mobile software keyboard shrinks visualViewport. */
  keyboardPosition?: 'center' | 'top' | 'none'
  /** Use for tap-opened dialogs or openers removed/replaced while the dialog is open. */
  returnFocusRef?: React.RefObject<HTMLElement | null>
}): React.JSX.Element {
  const { t } = useTranslation()
  const [mounted, setMounted] = React.useState(false)
  const contentRef = React.useCallback((node: HTMLDivElement | null) => setMounted(node !== null), [])
  const { viewportHeight, keyboardOffset, offsetTop } = useVisualViewportInset(mounted)
  const keyboardStyle: React.CSSProperties | undefined =
    keyboardPosition !== 'none' && keyboardOffset > 0 && viewportHeight !== null
      ? keyboardPosition === 'top'
        ? { top: offsetTop, bottom: 'auto', height: viewportHeight, maxHeight: viewportHeight }
        : {
            top: offsetTop + viewportHeight / 2,
            maxHeight: `min(${viewportHeight - 16}px, calc(100dvh - 2rem - var(--safe-top) - var(--safe-bottom)))`,
          }
      : undefined
  const openerRef = React.useRef<HTMLElement | null>(null)
  return (
    <Dialog.Portal>
      <DialogOverlay />
      <Dialog.Content
        ref={contentRef}
        className={cn(
          'fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100dvh-2rem-var(--safe-top)-var(--safe-bottom))] w-[calc(100%-1.5rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col',
          'overflow-hidden rounded-2xl border border-hairline bg-surface shadow-xl',
          'focus-visible:outline-none',
          'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=open]:duration-200',
          'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:duration-150',
          'motion-reduce:animate-none',
          className,
        )}
        {...props}
        style={keyboardStyle || style ? { ...keyboardStyle, ...style } : undefined}
        onOpenAutoFocus={(event) => {
          openerRef.current = document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null
          onOpenAutoFocus?.(event)
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event)
          if (event.defaultPrevented) return
          // Radix otherwise only restores its Trigger, absent in controlled dialogs.
          const target = returnFocusRef?.current ?? openerRef.current
          if (target?.isConnected && target !== document.body) {
            event.preventDefault()
            target.focus()
          }
        }}
      >
        {children}
        {!hideClose && (
          <Dialog.Close
            data-dialog-close
            className="absolute end-3.5 top-3.5 inline-flex items-center justify-center rounded-md p-1 text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
            aria-label={t('common.close')}
          >
            <X className="h-4 w-4" aria-hidden />
          </Dialog.Close>
        )}
      </Dialog.Content>
    </Dialog.Portal>
  )
}

export function DialogHeader({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return (
    <div
      className={cn('flex flex-none flex-col gap-1 border-b border-border px-4 py-3.5 text-start', className)}
      {...props}
    />
  )
}

export function DialogTitle({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof Dialog.Title>): React.JSX.Element {
  return (
    <Dialog.Title
      className={cn('text-sm font-bold text-foreground', className)}
      {...props}
    />
  )
}

export function DialogDescription({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof Dialog.Description>): React.JSX.Element {
  return (
    <Dialog.Description
      className={cn('text-xs text-muted-foreground', className)}
      {...props}
    />
  )
}
