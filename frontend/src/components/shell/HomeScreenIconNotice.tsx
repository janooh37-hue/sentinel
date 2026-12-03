import { useId } from 'react'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'

export function HomeScreenIconNotice({ onDismiss }: { onDismiss: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const titleId = useId()

  return (
    <section
      role="note"
      aria-labelledby={titleId}
      data-print-hide
      className="mx-3 my-2 shrink-0 rounded-xl border border-border bg-primary-soft p-3 text-foreground"
    >
      <div className="mx-auto grid max-w-3xl grid-cols-[1fr_auto] items-center gap-x-2">
        <h2 id={titleId} className="font-semibold text-primary-text">
          {t('homeScreenIcon.title')}
        </h2>
        <Button type="button" variant="ghost" size="icon" className="size-11" aria-label={t('common.close')} onClick={onDismiss}>
          <X aria-hidden="true" />
        </Button>
        <p className="col-span-2 text-sm leading-relaxed">{t('homeScreenIcon.instructions')}</p>
        <Button type="button" variant="secondary" className="col-span-2 mt-3 min-h-11 justify-self-end" onClick={onDismiss}>
          {t('common.done')}
        </Button>
      </div>
    </section>
  )
}
