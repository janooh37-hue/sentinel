/**
 * IntakePage — full-page host for IntakePanel.
 *
 * Route: /intake (lazy in App.tsx).
 */

import { useTranslation } from 'react-i18next'
import { IntakePanel } from '@/components/intake/IntakePanel'

export function IntakePage(): React.JSX.Element {
  const { t } = useTranslation()

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[760px] flex-1 px-3 pb-10 pt-3 sm:px-6 sm:pt-6 md:px-8">
        <header className="mb-3 sm:mb-6">
          <h1 className="text-xl font-bold tracking-tight text-foreground rtl:tracking-normal sm:text-2xl">
            {t('intake.pageTitle')}
          </h1>
          <div className="mt-0.5 text-[0.8em] text-muted-foreground sm:mt-1 sm:text-[0.86em]">
            {t('intake.pageSubtitle')}
          </div>
        </header>

        <IntakePanel />
      </div>
    </div>
  )
}
