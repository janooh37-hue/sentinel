// frontend/src/components/notify/SendButton.tsx
//
// Unified send button — routes through WhatsApp first, falls back to SMS.
// Replaces per-channel SendWhatsAppButton + SendSmsButton at each call site;
// a single button surfaces the channel that was actually used in a badge.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { sendNotify, getNotifyStatus, type NotifyStatus } from '../../lib/api'
import { SENDING_POLL_MS, skippedLabelKey, smsDeliveryTone } from '../../lib/smsDelivery'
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
        .catch(() => setLast({ ...last }))
    }, SENDING_POLL_MS)
    return () => clearTimeout(timer)
  }, [last, eventType, recordId])

  if (!caps.has('employees.notify') || !enabled) return null

  const accepted = last?.status === 'sent' || last?.status === 'queued'
  const tone = last ? smsDeliveryTone(last) : null
  const channelLabel = last?.channel ? t(`notify.channel.${last.channel}`) : ''
  // A skipped message was never attempted: say why, quietly, and keep "Send" (not "Resend").
  const skipped = last?.status === 'skipped'

  async function onClick() {
    if (accepted && !window.confirm(t('notify.confirmResend'))) return
    setBusy(true)
    setError(null)
    try {
      const res = await sendNotify(eventType, recordId)
      if (res.status === 'sent' || res.status === 'queued') {
        setLast({
          ...(last as NotifyStatus),
          status: res.status as NotifyStatus['status'],
          channel: (res.channel as NotifyStatus['channel']) ?? null,
          delivery_state: null,
          error: null,
          created_at: new Date().toISOString(),
          event_type: eventType,
          event_ref: `${eventType}:${recordId}`,
          fell_back: res.fell_back,
          fallback_reason: null,
          language: last?.language ?? 'ar',
          id: last?.id ?? 0,
        })
      } else {
        setError(res.error ?? t('notify.failed'))
      }
    } catch {
      setError(t('notify.failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="inline-flex items-center gap-1">
      <Button size="xs" variant="ghost" onClick={onClick} disabled={busy} title={t('notify.sendTitle')}>
        {busy ? t('notify.sending') : accepted ? t('notify.resend') : t('notify.send')}
      </Button>
      {tone === 'sending' && !error && !busy && (
        <span role="status" className="text-muted-foreground">{t('notify.sending')}</span>
      )}
      {(tone === 'sent' || tone === 'delivered') && !error && (
        <span aria-label={channelLabel}>&#10003; {channelLabel}</span>
      )}
      {skipped && !error && (
        <span className="text-muted-foreground">{t(skippedLabelKey(last.skip_reason))}</span>
      )}
      {(error || tone === 'failed') && (
        <span role="alert" title={error ?? last?.error ?? undefined}>
          &#9888; {t('notify.failed')}
        </span>
      )}
    </span>
  )
}
