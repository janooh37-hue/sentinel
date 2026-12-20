import { useTranslation } from 'react-i18next'
import { ManagerPickerField } from '@/components/application/fields/ManagerPickerField'
import { MultiRecipientPickerField } from '@/components/application/fields/MultiRecipientPickerField'
import { RecipientPickerField } from '@/components/application/fields/RecipientPickerField'

/** Addressee, signer, and copies for a cover letter. Fields: recipient_id, manager_id, cc. */
export function DutyCoverLetterFields(): React.JSX.Element {
  const { t } = useTranslation()
  const labels = (key: 'recipient' | 'signer' | 'copies') => ({
    label_en: t(`dutyLocations.cover.${key}`, { lng: 'en' }),
    label_ar: t(`dutyLocations.cover.${key}`, { lng: 'ar' }),
  })
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <RecipientPickerField name="recipient_id" {...labels('recipient')} required={false} />
      <ManagerPickerField name="manager_id" {...labels('signer')} required={false} />
      <div className="md:col-span-2">
        <MultiRecipientPickerField name="cc" {...labels('copies')} required={false} />
      </div>
    </div>
  )
}
