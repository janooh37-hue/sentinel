import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { FeedbackFaq } from '@/components/feedback/FeedbackFaq'
import { openFeedbackForm } from '@/components/feedback/feedbackFormStore'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'

export function FeedbackFaqPage(): React.JSX.Element {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')

  return (
    <div className="min-w-0 flex-1 overflow-y-auto bg-background">
      <div className="mx-auto max-w-[860px] px-4 pb-12 pt-5 md:px-8 md:pt-8">
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-[1.6em] font-bold text-foreground">{t('feedback.faq.title')}</h1>
          <div className="flex flex-wrap gap-2">
            <Link className={buttonVariants({ variant: 'secondary' })} to="/feedback">{t('feedback.mine.title')}</Link>
            <Button onClick={() => openFeedbackForm('help_question')}>{t('feedback.faq.ask')}</Button>
          </div>
        </header>
        <FeedbackFaq search={search} onSearch={setSearch} />
      </div>
    </div>
  )
}
