import { cva } from 'class-variance-authority'

export const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium leading-none transition-colors motion-reduce:transition-none active:brightness-95 disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background',
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-hover',
        secondary:
          'border border-border bg-surface text-foreground hover:bg-surface-tinted',
        outline:
          'border border-border bg-transparent text-foreground hover:bg-surface-tinted',
        ghost:
          'text-muted-foreground hover:bg-surface-tinted hover:text-foreground',
        destructive:
          'bg-destructive text-destructive-foreground hover:bg-destructive hover:underline',
        link:
          'text-primary underline-offset-4 hover:underline',
        // Final actions that reserve a reference number.
        commit: 'bg-primary text-primary-foreground font-semibold hover:bg-primary-hover shadow-sm',
      },
      size: {
        default: 'h-9 px-3.5 pointer-coarse:min-h-[44px]',
        sm: 'h-8 px-3 text-xs pointer-coarse:min-h-[44px]',
        xs: 'h-7 px-2.5 text-xs pointer-coarse:min-h-[44px]',
        lg: 'h-10 px-5 pointer-coarse:min-h-[44px]',
        commit: 'h-[42px] px-[18px] pointer-coarse:min-h-[44px]',
        icon: 'h-9 w-9 p-0 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]',
        'icon-sm': 'h-8 w-8 p-0 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)
