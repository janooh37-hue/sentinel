import * as TabsPrimitive from '@radix-ui/react-tabs'
import type { ComponentPropsWithoutRef } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'

export function Tabs(props: ComponentPropsWithoutRef<typeof TabsPrimitive.Root>): React.JSX.Element {
  const { i18n } = useTranslation()
  // Moving focus must not switch a document, discard form data or navigate away.
  return <TabsPrimitive.Root dir={i18n.dir()} activationMode="manual" {...props} />
}

export function TabsList({ className, ...props }: ComponentPropsWithoutRef<typeof TabsPrimitive.List>): React.JSX.Element {
  return (
    <TabsPrimitive.List
      className={cn(
        'flex min-w-0 max-w-full items-center gap-6 overflow-x-auto border-b border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        className,
      )}
      {...props}
    />
  )
}

export function TabsTrigger({ className, ...props }: ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>): React.JSX.Element {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        'relative flex h-10 shrink-0 items-center whitespace-nowrap text-sm font-medium leading-none text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none! focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-[44px]',
        'data-[state=active]:text-foreground data-[state=active]:after:absolute data-[state=active]:after:inset-x-0 data-[state=active]:after:bottom-0 data-[state=active]:after:h-0.5 data-[state=active]:after:bg-primary',
        className,
      )}
      {...props}
    />
  )
}

export function TabsContent({ className, ...props }: ComponentPropsWithoutRef<typeof TabsPrimitive.Content>): React.JSX.Element {
  return <TabsPrimitive.Content className={cn('mt-5 hidden:hidden', className)} {...props} />
}
