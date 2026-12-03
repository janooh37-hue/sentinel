import { ArrowLeft, FileSpreadsheet } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { Button } from '@/components/ui/button'

export type ImportStep = 'upload' | 'review' | 'done'

const STEPS: ReadonlyArray<{ id: ImportStep; labelKey: string }> = [
  { id: 'upload', labelKey: 'vehicles.import.stepUpload' },
  { id: 'review', labelKey: 'vehicles.import.stepReview' },
  { id: 'done', labelKey: 'vehicles.import.stepDone' },
]

export function ImportPageHeader({
  step,
  showReset,
  onReset,
}: {
  step: ImportStep
  showReset: boolean
  onReset: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const currentIndex = STEPS.findIndex((item) => item.id === step)

  return (
    <header className="shrink-0 border-b border-hairline bg-surface px-3 py-2.5 sm:px-6 md:py-4">
      <div className="mx-auto flex max-w-[1480px] flex-wrap items-start justify-between gap-2 sm:gap-3">
        <div className="min-w-0">
          <Link
            to="/vehicles"
            className="mb-1 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft className="h-3.5 w-3.5 rtl:rotate-180" aria-hidden />
            {t('vehicles.import.backToVehicles')}
          </Link>
          <h1 className="flex items-center gap-2 text-lg font-bold tracking-tight text-foreground sm:text-xl md:text-[1.55em]">
            <FileSpreadsheet className="h-5 w-5 shrink-0 text-primary sm:h-6 sm:w-6" strokeWidth={1.7} aria-hidden />
            {t('vehicles.import.title')}
          </h1>
          <p className="mt-1 hidden text-[0.82em] text-muted-foreground sm:block">
            {t('vehicles.import.description')}
          </p>
        </div>
        {showReset ? (
          <Button type="button" variant="ghost" size="sm" onClick={onReset}>
            {t('vehicles.import.chooseAnotherFile')}
          </Button>
        ) : null}
      </div>
      <ol
        className="mx-auto mt-2.5 flex max-w-[1480px] items-center gap-2 text-xs text-muted-foreground sm:mt-3"
        aria-label={t('vehicles.import.progressLabel')}
      >
        {STEPS.map((item, index) => {
          const isCurrent = index === currentIndex
          const active = index <= currentIndex
          return (
            <li
              key={item.id}
              aria-current={isCurrent ? 'step' : undefined}
              className={
                isCurrent
                  ? 'flex min-w-0 flex-1 items-center gap-2 sm:last:flex-none'
                  : 'hidden min-w-0 flex-1 items-center gap-2 sm:flex sm:last:flex-none'
              }
            >
              <span
                className={
                  active
                    ? 'flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground'
                    : 'flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-surface-raised text-xs font-bold'
                }
              >
                {index + 1}
              </span>
              <span
                className={
                  active
                    ? 'min-w-0 font-semibold text-foreground sm:truncate'
                    : 'min-w-0 sm:truncate'
                }
              >
                {t(item.labelKey)}
              </span>
              {isCurrent ? (
                <bdi
                  dir="ltr"
                  className="ms-auto shrink-0 rounded-full bg-surface-tinted px-2 py-0.5 font-mono text-[11px] font-semibold text-muted-foreground tabular-nums sm:hidden"
                >
                  {currentIndex + 1} / {STEPS.length}
                </bdi>
              ) : null}
              {index < STEPS.length - 1 ? (
                <span className="hidden h-px flex-1 bg-border sm:block" aria-hidden />
              ) : null}
            </li>
          )
        })}
      </ol>
    </header>
  )
}
