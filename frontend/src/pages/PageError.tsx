/**
 * For a page whose own content could not be loaded. Use it only while nothing is on screen:
 * a failed refresh keeps the page, and whatever is being written in it.
 */
import { useState } from 'react'
import { CloudOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { ApiError, apiErrorMessage } from '@/lib/api'
import { HelpPage, HelpStandalone } from './HelpPage'
import { NotFoundPage } from './NotFoundPage'

const TOPICS = ['load', 'unsaved'] as const

export function PageError({ error, retry }: { error: unknown; retry: () => unknown }): React.JSX.Element {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const status = error instanceof ApiError ? error.status : 0
  if (status === 403 || status === 404) return <NotFoundPage />
  // A refusal with its own reason is not a connection problem: give that reason.
  const refused = status >= 400 && status < 500 && ![401, 408, 429].includes(status)
  return (
    <HelpPage
      icon={CloudOff}
      title={t('pageError.title')}
      body={refused ? apiErrorMessage(error) : t('pageError.body')}
      topics={TOPICS}
      action={
        <Button disabled={busy} onClick={() => {
          setBusy(true)
          void Promise.resolve(retry()).finally(() => setBusy(false))
        }}>{t('common.retry')}</Button>
      }
    />
  )
}

/** Before anyone is known to be signed in. The sign-in page here would read as a sign-out. */
export function SessionError({ retry }: { retry: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <HelpStandalone t={t} icon={CloudOff} title={t('pageError.title')} body={t('pageError.session')} topics={TOPICS}>
      <Button onClick={retry}>{t('common.retry')}</Button>
    </HelpStandalone>
  )
}
