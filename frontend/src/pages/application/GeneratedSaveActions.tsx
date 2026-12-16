import { FileText } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { AttachmentsState } from '@/components/application/attachmentsState'
import { NotifyEmployeeToggle } from '@/components/notify/NotifyEmployeeToggle'
import { NotifyMessagePreview } from '@/components/notify/NotifyMessagePreview'
import { Button } from '@/components/ui/button'
import type { SigningPath } from '@/lib/api'
import type { NotifyPreviewRequest } from '@/lib/messageTemplates'

export interface GeneratedSaveActionsProps {
  signingPath: SigningPath | undefined
  showNotify: boolean
  notifyEmployee: boolean
  /** The switch sits at the event's "off by default" setting, untouched. */
  notifyOffByDefault?: boolean
  notifyDisabled: boolean
  saveDisabled: boolean
  saving: boolean
  hint: string
  previewBody: NotifyPreviewRequest | null
  onNotifyChange: (checked: boolean) => void
  onNotifyDefault?: (enabled: boolean) => void
  onSave: () => void
  employeeId?: string | null
  attachments?: AttachmentsState
  revising?: boolean
}

export function GeneratedSaveActions({
  signingPath,
  showNotify,
  notifyEmployee,
  notifyOffByDefault = false,
  notifyDisabled,
  saveDisabled,
  saving,
  hint,
  previewBody,
  onNotifyChange,
  onNotifyDefault,
  onSave,
  employeeId,
  attachments,
  revising,
}: GeneratedSaveActionsProps): React.JSX.Element {
  const { t } = useTranslation()
  const hintOn =
    signingPath === 'chain'
      ? 'application.notify.hintOnAtApproval'
      : 'application.notify.hintOn'
  const notificationHint = notifyEmployee
    ? `${t(hintOn)} ${t('application.actions.notificationChannel')}`
    : t(notifyOffByDefault ? 'application.notify.hintOffByDefault' : 'application.notify.hintOff')

  const papers = attachments ? [...Object.values(attachments.slots), ...attachments.extras].filter(Boolean) : []
  return (
    <section className="min-w-0 border-t pt-4 lg:border-s lg:border-t-0 lg:ps-5 lg:pt-0">
      <div className="flex flex-col gap-4">
        <div className="min-w-0">
          <h3 className="text-base font-semibold text-foreground">
            {t(saveDisabled && !saving ? 'application.actions.beforeSaving' : 'application.actions.readyToSave')}
          </h3>
          {employeeId && (
            <p className="mt-2 text-sm">{t('application.employeeHeader.title')}: <bdi dir="ltr" className="font-mono">{employeeId}</bdi></p>
          )}
          {papers.length > 0 && (
            <div className="mt-3 text-sm">
              <p className="font-medium">{t('application.attachments.title')}</p>
              <ul className="list-disc ps-5 text-muted-foreground">
                {papers.map((paper, index) => paper && (
                  <li key={index} className="break-words"><bdi>{paper.kind === 'staged' ? paper.filename : paper.label}</bdi></li>
                ))}
              </ul>
            </div>
          )}
          {showNotify && (
            <NotifyEmployeeToggle
              className="mt-3"
              checked={notifyEmployee}
              disabled={notifyDisabled || saving}
              onChange={onNotifyChange}
              label={t('application.notify.label')}
              hint={notificationHint}
            />
          )}
          {previewBody && (
            <NotifyMessagePreview
              key={`${previewBody.template_id}:${previewBody.employee_id}`}
              body={previewBody}
              notifyEmployee={notifyEmployee}
              onDefaultEnabled={onNotifyDefault}
            />
          )}
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {revising && !saveDisabled ? t('application.reviseHint') : hint}
        </p>
        <Button
          type="button"
          variant="commit"
          size="commit"
          disabled={saveDisabled || saving}
          onClick={onSave}
          aria-busy={saving}
          className="min-h-11 w-full"
        >
          <FileText className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
          {t('application.actions.saveToRecords')}
        </Button>
      </div>
    </section>
  )
}
