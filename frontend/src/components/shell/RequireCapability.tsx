/**
 * RequireCapability — route guard. When the user lacks `cap`, renders the
 * help page in place, keeping the URL. Backend enforcement remains the security boundary.
 */

import { useCapabilities } from '@/lib/useCapabilities'
import { NotFoundPage } from '@/pages/NotFoundPage'
import { PageError } from '@/pages/PageError'

function Spinner(): React.JSX.Element {
  return (
    <div className="flex flex-1 items-center justify-center">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-muted border-t-foreground" />
    </div>
  )
}

interface RequireAnyCapabilityProps {
  caps: readonly string[]
  children: React.ReactNode
}

/** Route guard for destinations shared by distinct capabilities. */
export function RequireAnyCapability({ caps, children }: RequireAnyCapabilityProps): React.JSX.Element {
  const { has, isLoading, retry } = useCapabilities()
  if (isLoading) return <Spinner />
  // The list of pages never arrived: that says nothing about this one.
  if (retry) return <PageError error={null} retry={retry} />
  if (!caps.some(has)) return <NotFoundPage />
  return <>{children}</>
}

export function RequireCapability({ cap, children }: { cap: string; children: React.ReactNode }): React.JSX.Element {
  return <RequireAnyCapability caps={[cap]}>{children}</RequireAnyCapability>
}
