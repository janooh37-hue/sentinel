import type { TFunction } from 'i18next'
import type { PermitRead } from '@/lib/api'
import { toast } from '@/lib/toast'

type Letter = Pick<PermitRead, 'approval_state' | 'book_ref'>

function restartsApproval(state: Letter['approval_state']): boolean {
  return state === 'pending' || state === 'approved'
}

export function permitEditNotice(t: TFunction, permit: Letter): string {
  if (!permit.approval_state) return t('permits.form.editUnknown')
  return restartsApproval(permit.approval_state)
    ? t('permits.form.editRestart')
    : t('permits.form.editDraft')
}

/** Automatic resubmission is best effort. A successful edit alone proves neither
 *  delivery nor approval, and a hidden letter has no visible approval state. */
export function reportPermitEdit(t: TFunction, before: Letter, saved: Letter): void {
  const state = saved.approval_state
  const options = { reference: saved.book_ref ?? undefined }
  if (state === 'none' && restartsApproval(before.approval_state)) {
    toast.warning(t('permits.form.restartFailed'), options)
  } else if (state === 'pending' || state === 'none' || state === 'approved' || state === 'returned' || state === 'rejected') {
    toast.success(t('permits.form.letterSaved', { status: t(`permits.approval.${state}`) }), options)
  } else {
    toast.success(t('permits.form.savedUnknown'))
  }
}
