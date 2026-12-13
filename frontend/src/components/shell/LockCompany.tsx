import { UsersRound } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { WorkforceCrewNames } from '@/components/WorkforceCrewNames'
import { useAuth } from '@/lib/authContext'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useCapabilities } from '@/lib/useCapabilities'
import { useWorkforceGlance } from '@/lib/workforceGlance'

export function LockCompany(): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const { user } = useAuth()
  const { has, isLoading } = useCapabilities()
  const { snapshot, dutyState } = useWorkforceGlance(
    isLoading || scopedRoleOf(user) !== null ? null : user, has,
  )
  // Only the live rotation list names companies. Personal hours and the
  // aggregate case range can both include the weekday office schedule.
  if (dutyState !== 'ready') return null
  const crews = snapshot?.current_shift.crews?.filter((crew) => crew.code !== 'office')
  if (!crews?.length) return null

  return (
    <div className="lock-company">
      <span><UsersRound aria-hidden size={18} />{t('lockScreen.onDutyNow')}</span>
      <strong><WorkforceCrewNames crews={crews} isAr={i18n.language.startsWith('ar')} /></strong>
    </div>
  )
}
