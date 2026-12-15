/**
 * Shared leave decision mutations (edit / amend / status / soft-delete) for the two
 * leave-detail surfaces — the desktop `RecordExpansion` and the mobile
 * `LeaveDetailDrawer` (TabRecords). Both previously hand-rolled these and had
 * drifted on cache invalidation (the drawer forgot `leave-balance`, the
 * expansion forgot `['leave', id]`); this hook invalidates the full set so both
 * stay consistent.
 */

import { ACTIVITY_STATEMENT_QUERY } from '@/pages/employees/statement/statementModel'
import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import { api, ApiError, apiErrorMessage } from '@/lib/api'
import type { LeaveAmend, LeaveRead, LeaveStatus, LeaveUpdate } from '@/lib/api'

export const LEAVE_EDIT_CAP = 'leaves.edit'
export const LEAVE_DELETE_CAP = 'leaves.delete'

type AmendChanges = Required<LeaveAmend>

/** A sign-gated leave keeps its deciding record in the toast's reference chip. */
export function leaveErrorToast(t: TFunction, err: unknown): Parameters<typeof toast.error> {
  if (err instanceof ApiError && err.code === 'LEAVE_SIGN_GATED') {
    return [t('leaves.signGatedToast'), {
      reference: String(err.details.ref_number ?? ''),
      description: t('leaves.signGated'),
    }]
  }
  if (err instanceof ApiError) {
    if (err.code === 'LEAVE_DATES_FORBIDDEN') return [t('leaves.edit.errors.datesForbidden')]
    if (err.code === 'LEAVE_DATES_INVALID') return [t('leaves.edit.errors.datesInvalid')]
    if (err.code === 'LEAVE_DUPLICATE') return [t('leaves.edit.errors.duplicate')]
  }
  return [apiErrorMessage(err)]
}

interface Params {
  leaveId: number
  employeeId: string
  /** Called after a successful status update (and after delete unless `onDeleted`). */
  onMutated?: () => void
  /** Called after a successful delete instead of `onMutated` (e.g. close the drawer). */
  onDeleted?: () => void
}

interface Decisions {
  updateMutation: UseMutationResult<
    unknown,
    Error,
    { status: LeaveStatus; n: string; notify?: boolean }
  >
  deleteMutation: UseMutationResult<unknown, Error, void>
  amendMutation: UseMutationResult<unknown, Error, AmendChanges>
  editMutation: UseMutationResult<LeaveRead, Error, Pick<LeaveUpdate, 'start_date' | 'end_date' | 'notes'>>
}

export function useLeaveDecisionActions({
  leaveId,
  employeeId,
  onMutated,
  onDeleted,
}: Params): Decisions {
  const { t } = useTranslation()
  const qc = useQueryClient()

  const invalidate = (): void => {
    void qc.invalidateQueries({ queryKey: ['leave', leaveId] })
    void qc.invalidateQueries({ queryKey: ['leaves-list'] })
    void qc.invalidateQueries({ queryKey: ['leave-balance', employeeId] })
    void qc.invalidateQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY] })
  }

  const updateMutation = useMutation({
    mutationFn: ({ status, n, notify }: { status: LeaveStatus; n: string; notify?: boolean }) =>
      // Only the Approve action passes an explicit choice, and only when the
      // operator flipped it away from the event default; reject/cancel omit it
      // so the backend applies their event default.
      api.updateLeave(leaveId, { status, notes: n || undefined, notify_employee: notify }),
    onSuccess: (_data, { status }) => {
      invalidate()
      if (status === 'Approved') toast.success(t('leaves.toast.approved'))
      else if (status === 'Rejected') toast.success(t('leaves.toast.rejected'))
      else if (status === 'Cancelled') toast.success(t('leaves.toast.cancelled'))
      else toast.success(t('common.savedToast'))
      onMutated?.()
    },
    onError: (err) => toast.error(...leaveErrorToast(t, err)),
  })

  const deleteMutation = useMutation({
    mutationFn: () => api.deleteLeave(leaveId),
    onSuccess: () => {
      invalidate()
      toast.success(t('leaves.toast.deleted'))
      ;(onDeleted ?? onMutated)?.()
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })

  const amendMutation = useMutation({
    mutationFn: (changes: AmendChanges) => api.amendLeave(leaveId, changes),
    onSuccess: () => {
      invalidate()
      void qc.invalidateQueries({ queryKey: ['books'] })
      toast.success(t('leaves.amend.toast'))
      onMutated?.()
    },
    onError: (err) => toast.error(...leaveErrorToast(t, err)),
  })

  const editMutation = useMutation({
    mutationFn: (changes: Pick<LeaveUpdate, 'start_date' | 'end_date' | 'notes'>) =>
      api.updateLeave(leaveId, changes),
    onSuccess: (leave) => {
      qc.setQueryData(['leave', leaveId], leave)
      invalidate()
      void qc.invalidateQueries({ queryKey: ['books'] })
      toast.success(t('leaves.edit.toast'))
      onMutated?.()
    },
    onError: (err) => toast.error(...leaveErrorToast(t, err)),
  })

  return { updateMutation, deleteMutation, amendMutation, editMutation }
}
