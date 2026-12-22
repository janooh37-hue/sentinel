export type SmsDeliveryTone = 'delivered' | 'failed' | 'sending' | 'sent' | 'skipped'
export type SkipReason = 'default_off' | 'user_off' | null | undefined

/** Collapse (send-time status, gateway delivery_state) into one badge tone.
 *  A send can be accepted (status='sent') yet fail at the SIM
 *  (delivery_state='Failed') — that must read as failed, not done. A skipped
 *  message was never attempted, so it is neither failed nor sending.
 *
 *  `queued` means the gateway has not accepted it yet. Once accepted it is
 *  `sent`: the WhatsApp gateway need not report delivery, so nothing may
 *  suggest that a confirmation is still coming. */
export function smsDeliveryTone(
  m: { status: string; delivery_state?: string | null },
): SmsDeliveryTone {
  if (m.status === 'skipped') return 'skipped'
  // SMS reports 'Delivered' and 'Failed'; WhatsApp 'delivered', 'read' and 'failed'.
  const delivery = m.delivery_state?.toLowerCase()
  if (delivery === 'delivered' || delivery === 'read') return 'delivered'
  if (delivery === 'failed' || m.status === 'failed') return 'failed'
  return m.status === 'queued' ? 'sending' : 'sent'
}

export const SENDING_POLL_MS = 3_000

/** Query refetch interval that follows a message until it is sent or fails. */
export function sendingPoll(messages: { status: string }[] | undefined): number | false {
  return messages?.some((m) => m.status === 'queued') ? SENDING_POLL_MS : false
}

/** i18n key explaining why a message was not sent. */
export function skippedLabelKey(reason: SkipReason): string {
  if (reason === 'default_off') return 'notify.skipped.defaultOff'
  if (reason === 'user_off') return 'notify.skipped.userOff'
  return 'notify.skipped.generic'
}
