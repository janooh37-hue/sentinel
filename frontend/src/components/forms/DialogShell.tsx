/**
 * The shell every record dialog is built on, plus the form scaffolding they
 * share, so dialogs across sections cannot drift into separate layouts.
 *
 * Surface: a bottom sheet on phones and a centred modal above `md` — the same
 * responsive treatment (and the same `.bottom-sheet` motion, reduced-motion
 * guarded in `index.css`) as the book preview. Radix unmounts the content when
 * the dialog closes, so any state a child form holds is discarded on close and
 * a reopened dialog starts from its defaults — no re-seeding effects.
 *
 * While a mutation is in flight the shell refuses close requests: a multi-step
 * save (create, then upload) dismissed half-way would leave the operator unsure
 * what landed.
 */

import { AlertTriangle, X } from 'lucide-react'
import { createContext, useContext, useLayoutEffect, useRef } from 'react'

import {
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogRoot,
  DialogTitle,
} from '@/components/ui/dialog'
import { FileUploadZone } from '@/components/ui/file-upload-zone'
import { Label } from '@/components/ui/label'
import { useVisualViewportInset } from '@/lib/useVisualViewportInset'
import { useIsMobile } from '@/lib/useIsMobile'
import { cn } from '@/lib/utils'

const KeyboardHeight = createContext<number | null>(null)

const SIZES = {
  md: 'md:max-w-lg',
  lg: 'md:max-w-2xl',
  xl: 'md:max-w-4xl',
} as const

interface ShellProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  /** Everything below the header — normally a `<form>`. */
  children: React.ReactNode
  size?: keyof typeof SIZES
  /** Blocks Escape / overlay / close-button dismissal while saving. */
  busy?: boolean
  returnFocusRef?: React.RefObject<HTMLElement | null>
  onOpenAutoFocus?: React.ComponentPropsWithoutRef<typeof DialogContent>['onOpenAutoFocus']
  onPointerDownOutside?: React.ComponentPropsWithoutRef<typeof DialogContent>['onPointerDownOutside']
}

export function DialogShell({
  open,
  onOpenChange,
  title,
  description,
  children,
  size = 'lg',
  busy = false,
  returnFocusRef,
  onOpenAutoFocus,
  onPointerDownOutside,
}: ShellProps): React.JSX.Element {
  const { viewportHeight, keyboardOffset, offsetTop } = useVisualViewportInset(open)
  const isMobile = useIsMobile()
  // Safari can pan the entire keyboard gap above the viewport (bottom inset = 0).
  const visibleHeight = isMobile && (keyboardOffset >= 1 || offsetTop > 0) ? viewportHeight : null
  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return
        onOpenChange(next)
      }}
    >
      <DialogContent
        keyboardPosition={isMobile ? 'none' : 'center'}
        style={visibleHeight !== null ? {
          top: 'auto', bottom: keyboardOffset, maxHeight: visibleHeight - 16,
        } : undefined}
        returnFocusRef={returnFocusRef}
        onOpenAutoFocus={onOpenAutoFocus}
        onPointerDownOutside={onPointerDownOutside}
        onEscapeKeyDown={(event) => {
          // An open suggestion list takes the first Escape; the form keeps its input.
          if (document.activeElement?.matches('[data-employee-picker-input][aria-expanded="true"]')) event.preventDefault()
        }}
        hideClose={busy}
        className={cn(
          'bottom-sheet w-full inset-x-0 bottom-0 top-auto max-h-[92dvh] max-w-none translate-x-0 translate-y-0 rounded-b-none rounded-t-2xl transition-none',
          'md:inset-auto md:left-1/2 md:top-1/2 md:max-h-[88dvh] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-2xl',
          SIZES[size],
        )}
      >
        {/* Grabber — the sheet affordance on touch; the modal has none. */}
        <span
          aria-hidden
          className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-hairline md:hidden"
        />
        <DialogHeader className={cn('pe-10 pointer-coarse:pe-16', visibleHeight !== null && 'py-2')}>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className={visibleHeight !== null ? 'sr-only' : undefined}>{description}</DialogDescription>
        </DialogHeader>
        <KeyboardHeight.Provider value={visibleHeight}>{children}</KeyboardHeight.Provider>
      </DialogContent>
    </DialogRoot>
  )
}

// Scroll only the sheet body. scrollIntoView also pans the document on iOS.
function revealField(body: HTMLDivElement): void {
  const field = document.activeElement
  if (!field?.matches('input, textarea, select, [contenteditable="true"]') || !body.contains(field)) return
  const bounds = body.getBoundingClientRect()
  const rect = field.getBoundingClientRect()
  const inset = 8
  if (rect.top < bounds.top + inset || rect.height + 2 * inset > bounds.height) {
    body.scrollTop += rect.top - bounds.top - inset
  } else if (rect.bottom > bounds.bottom - inset) {
    body.scrollTop += rect.bottom - bounds.bottom + inset
  }
}

/** The scrolling middle of a dialog. */
export function DialogBody({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}): React.JSX.Element {
  const body = useRef<HTMLDivElement>(null)
  const height = useContext(KeyboardHeight)
  useLayoutEffect(() => {
    if (height !== null && body.current) revealField(body.current)
  }, [height])
  return (
    <div
      ref={body}
      onFocusCapture={height === null ? undefined : (event) => revealField(event.currentTarget)}
      className={cn('flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto overscroll-contain px-4 py-4 last:pb-[calc(1rem+var(--safe-bottom))] md:last:pb-4 [&:has(+[data-dialog-close])]:pb-[calc(1rem+var(--safe-bottom))] md:[&:has(+[data-dialog-close])]:pb-4', className)}
    >
      {children}
    </div>
  )
}

/** The pinned action row. Actions read end-aligned in both directions. */
export function DialogFooter({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex flex-none flex-wrap items-center justify-end gap-2 border-t border-border px-4 pt-3 pb-[calc(0.75rem+var(--safe-bottom))] md:pb-3">
      {children}
    </div>
  )
}

/** Two columns above `sm`, one below. `full` on a field spans both. */
export function FieldGrid({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">{children}</div>
}

export function Field({
  id,
  label,
  hint,
  error,
  required = false,
  full = false,
  children,
}: {
  /** Must match the control's `id` so the label is associated. */
  id: string
  label: string
  hint?: string
  error?: string
  required?: boolean
  full?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', full && 'sm:col-span-2')}>
      <Label htmlFor={id}>
        {label}
        {required && (
          <span aria-hidden className="ms-0.5 text-accent">
            *
          </span>
        )}
      </Label>
      {children}
      {hint && <span className="text-[0.72em] leading-snug text-muted-foreground">{hint}</span>}
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </div>
  )
}

/**
 * The one error region per dialog: client validation first, then whatever the
 * server rejected. `id` is what the offending controls point at with
 * `aria-describedby`, so a screen reader reaches the reason from the field.
 */
export function FormAlert({
  id,
  message,
}: {
  id: string
  message: string | null
}): React.JSX.Element | null {
  if (!message) return null
  return (
    <p
      id={id}
      role="alert"
      className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-text"
    >
      <AlertTriangle aria-hidden strokeWidth={1.75} className="mt-px h-3.5 w-3.5 shrink-0" />
      <span dir="auto">{message}</span>
    </p>
  )
}

/** A drop zone that, once a file is chosen, shows its name with a clear
 *  button — the operator has to be able to see and undo the choice before the
 *  upload happens on submit. */
export function UploadSlot({
  label,
  accept,
  file,
  onFile,
  onClear,
  clearLabel,
  disabled = false,
  hint,
}: {
  label: string
  accept: string
  file: File | null
  onFile: (file: File) => void
  onClear: () => void
  clearLabel: string
  disabled?: boolean
  hint?: string
}): React.JSX.Element {
  if (file) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-raised px-3 py-2">
        <span className="min-w-0 flex-1">
          <span className="block text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">
            {label}
          </span>
          <span className="block truncate text-sm text-foreground" dir="auto">
            {file.name}
          </span>
        </span>
        <button
          type="button"
          onClick={onClear}
          disabled={disabled}
          aria-label={clearLabel}
          title={clearLabel}
          className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] rounded-md p-1 text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
    )
  }
  return (
    <FileUploadZone
      accept={accept}
      label={label}
      hint={hint}
      disabled={disabled}
      onFile={onFile}
    />
  )
}
