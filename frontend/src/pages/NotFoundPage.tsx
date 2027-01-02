/**
 * Shown in place for an unknown path, a record the API reports as missing, and a page or
 * record the account cannot open. They look the same on purpose, as on GitHub: nobody is
 * told that something they cannot open exists. The URL is kept.
 */
import { Compass } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { HelpPage } from './HelpPage'

const TOPICS = ['page', 'work'] as const

export function NotFoundPage(): React.JSX.Element {
  const { t } = useTranslation()
  return <HelpPage icon={Compass} title={t('notFound.title')} body={t('notFound.body')} topics={TOPICS} />
}
