import { Loader2, Upload } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'

export function MultiFileUploadZone({
  accept,
  label,
  busy,
  disabled,
  onFiles,
}: {
  accept: string
  label: string
  busy: boolean
  disabled: boolean
  onFiles: (files: readonly File[]) => void | Promise<void>
}): React.JSX.Element {
  const { t } = useTranslation()
  const blocked = busy || disabled

  return (
    <label
      className={cn(
        'flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border px-4 py-6 text-center transition-colors',
        'focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background',
        blocked
          ? 'cursor-not-allowed opacity-70'
          : 'cursor-pointer hover:border-primary hover:bg-surface-tinted',
      )}
    >
      <input
        type="file"
        accept={accept}
        multiple
        disabled={blocked}
        className="sr-only"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          if (files.length > 0) void onFiles(files)
        }}
      />
      {busy ? (
        <>
          <Loader2
            role="status"
            aria-label={t('common.loading')}
            strokeWidth={2}
            className="h-5 w-5 animate-spin text-primary motion-reduce:animate-none"
          />
          <span className="text-xs text-muted-foreground">{t('common.loading')}</span>
        </>
      ) : (
        <>
          <Upload className="h-5 w-5 text-muted-foreground" strokeWidth={1.75} aria-hidden />
          <span className="text-sm font-medium text-foreground">{label}</span>
        </>
      )}
    </label>
  )
}
