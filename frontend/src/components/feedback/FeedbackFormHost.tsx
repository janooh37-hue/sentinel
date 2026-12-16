/**
 * The shell's Feedback form, opened through `openFeedbackForm` (feedbackFormStore).
 * Mounted once in App's Shell, which serves the normal and both scoped shells.
 * A sent submission toasts its ref with a way to open it under My feedback.
 */
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'

import { useAuth } from '@/lib/authContext'
import { FEEDBACK_MINE_KEY } from '@/lib/feedback'
import { scopedRoleOf } from '@/lib/scopedRole'
import { toast } from '@/lib/toast'
import { useCapabilities } from '@/lib/useCapabilities'

import { FeedbackDialog } from './FeedbackDialog'
import { closeFeedbackForm, useFeedbackFormState } from './feedbackFormStore'

export function FeedbackFormHost(): React.JSX.Element | null {
  const { t } = useTranslation()
  const { seq, kind, open } = useFeedbackFormState()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { user } = useAuth()
  const { has } = useCapabilities()

  if (!open) return null
  return (
    <FeedbackDialog
      key={seq}
      open
      onOpenChange={(next) => {
        if (!next) closeFeedbackForm()
      }}
      initialKind={kind}
      recordHelp={!!user && !scopedRoleOf(user) && has('books.view')}
      pathname={pathname}
      onSent={(detail) => {
        closeFeedbackForm()
        void qc.invalidateQueries({ queryKey: FEEDBACK_MINE_KEY, exact: true })
        toast.success(t('feedback.form.sent'), {
          reference: detail.ref,
          action: { label: t('feedback.form.open'), onClick: () => navigate(`/feedback/${detail.id}`) },
        })
      }}
    />
  )
}
