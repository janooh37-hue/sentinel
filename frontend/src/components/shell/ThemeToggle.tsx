import { Moon, Sun } from 'lucide-react'
import { useTranslation } from 'react-i18next'

type Theme = 'light' | 'dark'

interface Props {
  value: Theme
  onChange: (next: Theme) => void
}

export function ThemeToggle({ value, onChange }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const isDark = value === 'dark'
  const Icon = isDark ? Sun : Moon
  const label = t(isDark ? 'nav.switchLight' : 'nav.switchDark')
  return (
    <label title={label} className="theme-switch relative grid h-[30px] w-9 shrink-0 cursor-pointer place-items-center rounded-md text-foreground hover:bg-surface-tinted has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring pointer-coarse:size-[44px]">
      <input
        type="checkbox"
        role="switch"
        checked={isDark}
        onChange={event => onChange(event.target.checked ? 'dark' : 'light')}
        aria-label={label}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
      />
      <Icon className="pointer-events-none size-[1.15em]" strokeWidth={1.8} aria-hidden />
    </label>
  )
}
