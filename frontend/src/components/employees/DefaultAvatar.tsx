import { cn } from '@/lib/utils'

/** The neutral head-and-shoulders shown where an employee has no photo. It fills its tile,
 *  and like a photo it looks the same in light and dark themes. */
export function DefaultAvatar({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 80 80"
      aria-hidden="true"
      focusable="false"
      data-testid="default-avatar"
      className={cn('block h-full w-full bg-[#eef1f4] text-[#aab3be]', className)}
    >
      <g fill="currentColor">
        <ellipse cx="40" cy="24" rx="12" ry="13.5" />
        <path d="M34 41h12c9.5 0 16.5 5 18.200 12.500 1 4.500 1.300 8.500 1.100 11.500-.1 1.800-.6 2.900-2 3.900C58 72.300 49.500 74 40 74s-18-1.700-23.300-5.100c-1.400-1-1.900-2.100-2-3.900-.2-3 .1-7 1.100-11.500C17.500 46 24.500 41 34 41Z" />
      </g>
    </svg>
  )
}
