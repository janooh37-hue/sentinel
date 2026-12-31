import { useCallback, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'

import { portal } from './api'
import { useLoad, usePage } from './page'

/** Each mounted preview owns its URL. Only the blob survives navigation. */
export function BlobImage({ blob, alt, className }: { blob: Blob; alt: string; className: string }) {
  const attach = useCallback((image: HTMLImageElement | null) => {
    if (!image) return
    const url = URL.createObjectURL(blob)
    image.src = url
    return () => URL.revokeObjectURL(url)
  }, [blob])
  return <img ref={attach} alt={alt} className={className} />
}

export function CurrentPhoto({ version, alt, className }: { version: string; alt: string; className: string }) {
  const { data } = useLoad(() => portal.photo(version), version)
  return data ? <BlobImage blob={data} alt={alt} className={className} /> : null
}

export function BigButton({
  busy = false,
  quiet = false,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; quiet?: boolean }) {
  const { s } = usePage()
  return (
    <button
      type="button"
      {...props}
      disabled={props.disabled || busy}
      className={`flex min-h-[3.5rem] w-full items-center justify-center gap-2 rounded-xl px-4 py-2 text-[1.1em] font-semibold focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring disabled:opacity-55 ${
        quiet
          ? 'border-2 border-border-strong bg-surface text-foreground'
          : 'bg-primary text-primary-foreground'
      }`}
    >
      {busy ? (
        <>
          <Loader2 className="size-6 animate-spin" aria-hidden />
          {s.sending}
        </>
      ) : (
        children
      )}
    </button>
  )
}

export function Problem({ code }: { code: string | null }) {
  const { s } = usePage()
  if (!code) return null
  return (
    <p role="alert" className="rounded-xl border-2 border-destructive/40 bg-accent-soft p-4 font-medium text-destructive-text">
      {s.errors[code] ?? s.errors['UNKNOWN']}
    </p>
  )
}

export function Loaded<T>({
  from,
  children,
}: {
  from: { data: T | undefined; problem: string | null; reload: () => void }
  children: (data: T) => ReactNode
}) {
  const { s } = usePage()
  if (from.problem)
    return (
      <div className="space-y-4">
        <Problem code={from.problem} />
        <BigButton quiet onClick={from.reload}>
          {s.retry}
        </BigButton>
      </div>
    )
  if (from.data === undefined)
    return (
      <p role="status" className="flex items-center justify-center gap-3 py-12 text-muted-foreground">
        <Loader2 className="size-6 animate-spin" aria-hidden />
        {s.loading}
      </p>
    )
  return children(from.data)
}

export function Screen({ title, children }: { title: string; children: ReactNode }) {
  const { s, lang } = usePage()
  const Arrow = lang === 'ar' ? ChevronRight : ChevronLeft
  return (
    <div className="space-y-5">
      <button
        type="button"
        onClick={() => window.history.back()}
        className="-ms-2 flex min-h-[3rem] items-center gap-1 rounded-lg px-2 font-semibold text-primary-text focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring"
      >
        <Arrow className="size-7" aria-hidden />
        {s.back}
      </button>
      <h1 className="text-[1.5em] font-bold leading-tight">{title}</h1>
      {children}
    </div>
  )
}

export function Rows({ children }: { children: ReactNode }) {
  return (
    <ul className="divide-y-2 divide-hairline overflow-hidden rounded-2xl border-2 border-border bg-surface">
      {children}
    </ul>
  )
}

export function Choice({
  name,
  options,
  value,
  onChange,
}: {
  name: string
  options: [string, string][]
  value: string
  onChange: (value: string) => void
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      {options.map(([key, label]) => (
        <label
          key={key}
          className={`flex min-h-[3.5rem] cursor-pointer items-center gap-3 rounded-xl border-2 p-3 font-medium has-[:focus-visible]:ring-4 has-[:focus-visible]:ring-ring ${
            value === key ? 'border-primary bg-primary-soft text-primary-on-soft' : 'border-border-strong bg-surface'
          }`}
        >
          <input
            type="radio"
            name={name}
            checked={value === key}
            onChange={() => onChange(key)}
            className="size-5 shrink-0 accent-primary"
          />
          {label}
        </label>
      ))}
    </div>
  )
}
