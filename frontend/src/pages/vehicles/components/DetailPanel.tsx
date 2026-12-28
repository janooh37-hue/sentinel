import { cn } from '@/lib/utils'

export function Panel({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <section className={cn('overflow-hidden rounded-b-md border border-t-2 border-border border-t-primary bg-surface', className)}>
      {children}
    </section>
  )
}

export function PanelHeader({
  title,
  subtitle,
  actions,
}: {
  title: string
  subtitle?: React.ReactNode
  actions?: React.ReactNode
}): React.JSX.Element {
  return (
    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3 py-2.5">
      <div className="min-w-0">
        <h2 className="text-[0.88rem] font-semibold tracking-tight text-foreground">{title}</h2>
        {subtitle != null && (
          <p className="mt-0.5 text-[0.7rem] text-muted-foreground">{subtitle}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  )
}
