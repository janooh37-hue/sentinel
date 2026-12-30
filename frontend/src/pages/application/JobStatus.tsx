/**
 * JobStatus — polls GET /api/v1/jobs/{jobId} until done or failed.
 *
 * Polling schedule: 500 ms for the first 5 s, then 2 s thereafter.
 * On done: renders DocPreview + download buttons.
 * On failed: renders the error message with code and notifies onFailed.
 * If monitoring is abandoned after network errors, notifies onPollingStopped.
 */

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle } from 'lucide-react'

import { api } from '@/lib/api'
import type { JobStatusResponse } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { useFakeProgress, useReducedMotion } from '@/lib/useFakeProgress'
import { DocPreview } from './DocPreview'

interface JobStatusProps {
  jobId: string
  onDone?: (job: JobStatusResponse) => void
  onFailed?: (job: JobStatusResponse) => void
  onPollingStopped?: () => void
  onExitPreview?: () => void
  canCheckRecords?: boolean
  checkRecordsHref?: string
}

export function JobStatus({
  jobId, onDone, onFailed, onPollingStopped, onExitPreview, canCheckRecords, checkRecordsHref = '/books',
}: JobStatusProps): React.JSX.Element {
  const { t } = useTranslation()
  const [job, setJob] = useState<JobStatusResponse | null>(null)
  const [pollError, setPollError] = useState(false)
  const [paused, setPaused] = useState(false)
  const reducedMotion = useReducedMotion()

  // Keep the latest callbacks so the jobId-keyed poll effect always uses them.
  const onDoneRef = useRef(onDone)
  useEffect(() => {
    onDoneRef.current = onDone
  }, [onDone])
  const onFailedRef = useRef(onFailed)
  useEffect(() => {
    onFailedRef.current = onFailed
  }, [onFailed])
  const onPollingStoppedRef = useRef(onPollingStopped)
  useEffect(() => {
    onPollingStoppedRef.current = onPollingStopped
  }, [onPollingStopped])

  // Stop retrying after this many consecutive poll failures so a downed
  // server doesn't keep the timer alive indefinitely.
  const MAX_POLL_ERRORS = 5

  useEffect(() => {
    if (paused) return
    const start = Date.now()
    let errors = 0
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    async function poll(): Promise<void> {
      let result: JobStatusResponse | undefined
      try {
        result = await api.getJob(jobId)
      } catch {
        if (cancelled) return
        setPollError(true)
        if (++errors >= MAX_POLL_ERRORS) {
          setPaused(true)
          onPollingStoppedRef.current?.()
          return
        }
      }
      if (cancelled) return
      if (result) {
        errors = 0
        setPollError(false)
        setJob(result)
        if (result.status === 'done') {
          onDoneRef.current?.(result)
          return
        }
        if (result.status === 'failed') {
          onFailedRef.current?.(result)
          return
        }
      }
      timer = setTimeout(poll, Date.now() - start < 5_000 ? 500 : 2_000)
    }

    void poll()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [jobId, paused])

  const status = job?.status ?? 'queued'
  const isWorking = status === 'queued' || status === 'running'
  const isDone = status === 'done'
  const isFailed = status === 'failed'

  // Fake-fast progress for the generate wait. `active` drives the fast-fill +
  // crawl; `done` snaps to 100 and holds. On failure/give-up `active` drops
  // and the bar hides cleanly with no snap. `visible` stays true through the
  // brief 100% hold, so we keep the bar mounted until it self-hides before
  // swapping in the rendered preview.
  const progress = useFakeProgress({
    active: isWorking && !paused,
    done: isDone,
    reducedMotion,
  })

  if (paused) {
    return (
      <div role="alert" className="mx-auto flex max-w-md flex-col items-center gap-3 py-12 text-center">
        <p className="font-semibold">{t('application.jobStatus.unknown')}</p>
        <p className="text-sm text-muted-foreground">
          {t(onExitPreview ? 'application.jobStatus.previewInterrupted' : 'application.jobStatus.interrupted')}
        </p>
        <Button type="button" onClick={() => {
          setPollError(false)
          setPaused(false)
        }}>
          {t('application.jobStatus.resume')}
        </Button>
        {onExitPreview ? (
          <Button type="button" variant="outline" onClick={onExitPreview}>{t('application.editFields')}</Button>
        ) : canCheckRecords ? (
          <a href={checkRecordsHref} target="_blank" rel="noopener" className="text-sm underline underline-offset-4">
            {t(checkRecordsHref === '/ledger' ? 'application.jobStatus.checkLedger' : 'application.jobStatus.checkRecords')}
          </a>
        ) : null}
      </div>
    )
  }

  // --- loading / queued / running (and the brief 100% hold after done) ---
  if ((isWorking || (isDone && progress.visible)) && !isFailed) {
    return (
      <GenerateProgress
        value={progress.value}
        label={t(`application.jobStatus.${isDone ? 'done' : status}`)}
        error={pollError ? t('errors.network') : null}
      />
    )
  }

  // Only a terminal server response establishes failure.
  if (isFailed) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
        <AlertCircle className="h-8 w-8 text-destructive" strokeWidth={1.8} />
        <div>
          <p className="text-sm font-medium text-foreground">
            {t('application.jobStatus.failed')}
          </p>
          {job?.error_code && job.error_code !== 'STAGED_ATTACHMENT_MISSING' && (
            <p className="mt-1 font-mono text-xs text-muted-foreground">{job.error_code}</p>
          )}
          {job?.error_message && (
            <p className="mt-1 text-xs text-destructive">
              {job.error_code === 'LEAVE_ALREADY_ISSUED'
                ? t('application.leaveAlreadyIssuedNoRef')
                : job.error_code === 'STAGED_ATTACHMENT_MISSING'
                  ? t('application.attachments.stagedMissing')
                  : job.error_message}
            </p>
          )}
        </div>
      </div>
    )
  }

  // --- done (after the progress bar's 100% hold has elapsed) ---
  return <DocPreview documents={job?.documents ?? []} />
}

/** The generate/preview wait: a fake-fast progress bar with a status label.
 * The numeric value comes from useFakeProgress; this component is presentation
 * only. The bar fills from the inline-start (right in RTL via the Progress
 * component's direction-aware indicator). */
function GenerateProgress({
  value,
  label,
  error,
}: {
  value: number
  label: string
  error: string | null
}): React.JSX.Element {
  return (
    <div className="flex flex-col items-center justify-center gap-4 py-16 text-center">
      <div className="w-full max-w-xs">
        <Progress
          value={value}
          aria-label={label}
          aria-valuetext={label}
        />
        <p className="mt-3 text-sm text-muted-foreground">{label}</p>
        {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
      </div>
    </div>
  )
}
