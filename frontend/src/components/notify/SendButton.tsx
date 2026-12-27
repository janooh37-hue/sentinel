// frontend/src/components/notify/SendButton.tsx
//
// Unified send button — routes through WhatsApp first, falls back to SMS.
// Replaces per-channel SendWhatsAppButton + SendSmsButton at each call site;
// a single button surfaces the channel that was actually used in a badge.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { sendNotify, getNotifyStatus, type NotifyStatus } from '../../lib/api'
import { OUTCOME_UNKNOWN, SENDING_POLL_MS, isFinalError, isOutcomeUnknown, skippedLabelKey, smsDeliveryTone } from '../../lib/smsDelivery'
import { useCapabilities } from '../../lib/useCapabilities'
import { Button } from '@/components/ui/button'

interface Props {
  eventType: string
  recordId: number
}

export function SendButton({ eventType, recordId }: Props) {
  const { t } = useTranslation()
  const caps = useCapabilities()
  const [enabled, setEnabled] = useState(false)
  const [last, setLast] = useState<NotifyStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    getNotifyStatus(eventType, recordId)
      .then((res) => {
        if (alive) {
          setEnabled(res.enabled)
          setLast(res.last)
        }
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [eventType, recordId])

  // A queued message goes out in the background: follow it until it is sent or fails.
  useEffect(() => {
    if (last?.status !== 'queued') return
    const timer = setTimeout(() => {
      getNotifyStatus(eventType, recordId)
        .then((res) => setLast(res.last))
        .catch((reason) => {
          if (!isFinalError(reason)) setLast({ ...last }) // ask again
        })
    }, SENDING_POLL_MS)
    return () => clearTimeout(timer)
  }, [last, eventType, recordId])

  if (!caps.has('employees.notify') || !enabled) return null

  const accepted = last?.status === 'sent' || last?.status === 'queued'
  const tone = last ? smsDeliveryTone(last) : null
  const maybeArrived = last != null && isOutcomeUnknown(last)
  const channelLabel = last?.channel ? t(`notify.channel.${last.channel}`) : ''
  // A skipped message was never attempted: say why, quietly, and keep "Send" (not "Resend").
  const skipped = last?.status === 'skipped'

  async function onClick() {
    if (maybeArrived && !window.confirm(`${t('notify.outcomeUnknown')}\n${t('notify.confirmResend')}`)) return
    if (accepted && !window.confirm(t('notify.confirmResend'))) return
    setBusy(true)
    setError(null)
    // A failure is kept too: an unknown outcome must be asked about before a repeat.
    const keep = (res: Pick<NotifyStatus, 'status' | 'channel' | 'error' | 'fell_back'>): void => setLast({
      ...(last as NotifyStatus),
      ...res,
      delivery_state: null,
      created_at: new Date().toISOString(),
      event_type: eventType,
      event_ref: `${eventType}:${recordId}`,
      fallback_reason: null,
      language: last?.language ?? 'ar',
      id: last?.id ?? 0,
    })
    try {
      const res = await sendNotify(eventType, recordId)
      keep({
        status: res.status as NotifyStatus['status'],
        channel: (res.channel as NotifyStatus['channel']) ?? null,
        error: res.error,
        fell_back: res.fell_back,
      })
    } catch (reason) {
      if (isFinalError(reason)) setError(t('notify.failed'))
      else keep({ status: 'failed', channel: null, error: OUTCOME_UNKNOWN, fell_back: false })
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="inline-flex items-center gap-1">
      <Button size="xs" variant="ghost" onClick={onClick} disabled={busy} title={t('notify.sendTitle')}>
        {busy ? t('notify.sending') : accepted ? t('notify.resend') : t('notify.send')}
      </Button>
      {/* Always present, so a screen reader hears the outcome replace "Sending…". */}
      <span role="status">
        {error ? null : tone === 'sending' && !busy ? (
          <span className="text-muted-foreground">{t('notify.sending')}</span>
        ) : tone === 'sent' || tone === 'delivered' ? (
          <span aria-label={channelLabel}>&#10003; {channelLabel}</span>
        ) : tone === 'failed' ? (
          <span title={maybeArrived ? undefined : (last?.error ?? undefined)}>
            &#9888; {maybeArrived ? t('notify.outcomeUnknown') : t('notify.failed')}
          </span>
        ) : null}
      </span>
      {skipped && !error && (
        <span className="text-muted-foreground">{t(skippedLabelKey(last.skip_reason))}</span>
      )}
      {error && (
        <span role="alert" title={error}>
          &#9888; {t('notify.failed')}
        </span>
      )}
    </span>
  )
}
