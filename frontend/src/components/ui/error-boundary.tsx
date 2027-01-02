/**
 * ErrorBoundary: catches render errors and shows the help page with Reload and
 * "Report this problem" instead of a blank screen.
 *
 * Mounted twice. Inside the shell (`inShell`) the menu stays and the reader's own pages
 * are listed. Around the whole app nothing can be relied on, not even the router, query
 * client or session, so that version uses plain links and the built-in questions only.
 *
 * The report form opens as a Problem, prefilled with the crash report id and the error
 * message. Once sent, the page shows the ref and a full-page link to it under My feedback.
 */

import { Component, type ErrorInfo, type ReactNode } from 'react'
import { CloudOff, TriangleAlert } from 'lucide-react'

import { FeedbackDialog } from '@/components/feedback/FeedbackDialog'
import type { Topic } from '@/components/feedback/faqAssistant'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { APP_VERSION } from '@/lib/appVersion'
import { api } from '@/lib/api'
import { copyToClipboard } from '@/lib/clipboard'
import { ERROR_MESSAGE_MAX, type FeedbackMineDetail } from '@/lib/feedback'
import i18n from '@/lib/i18n'
import { HELP_HEADING, HELP_PAGE, HelpHeader, HelpPage } from '@/pages/HelpPage'

interface Props {
  children: ReactNode
  /** Inside the router and session: show the full help page. */
  inShell?: boolean
  /** A new value (the next page) clears the error. */
  resetKey?: string
}

interface State {
  error: Error | null
  /** From the crash report this boundary filed; null until (or unless) it lands. */
  crashReportId: string | null
  reportOpen: boolean
  /** Bumped on every open so the form starts empty each time. */
  reportSeq: number
  sent: FeedbackMineDetail | null
  /** The Report form itself threw: drop it and its button, keep the crash screen. */
  reportFailed: boolean
}

const CLEAR: State = { error: null, crashReportId: null, reportOpen: false, reportSeq: 0, sent: null, reportFailed: false }
const TOPICS: readonly Topic[] = ['load', 'unsaved']
/** A page's code file that never arrived (each browser words it differently), not a fault in the page. */
const NOT_DOWNLOADED = /dynamically imported module|importing a module script|unable to preload/i

/** Contains a failure of the Report form, so the crash screen above it always renders. */
class ReportGuard extends Component<{ children: ReactNode; onFail: () => void }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidCatch(error: Error): void {
    console.error('[ErrorBoundary] report form failed', error)
    this.props.onFail()
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = CLEAR

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  componentDidUpdate(previous: Props): void {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState(CLEAR)
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary]', error, info)
    void api.postCrashReport({
      message: error.message.slice(0, 1024),
      stack: (error.stack ?? info.componentStack ?? null)?.slice(0, 65536) ?? null,
      browser: navigator.userAgent,
      timestamp: new Date().toISOString(),
      severity: 'error',
    }).then((report) => {
      if (this.state.error === error) this.setState({ crashReportId: report.report_id })
    }).catch(() => {
      // Fire-and-forget — don't let a crash-report failure cascade.
    })
  }

  private copyDiagnostic = (): void => {
    const blob = {
      version: APP_VERSION,
      timestamp: new Date().toISOString(),
      browser: navigator.userAgent,
      error: this.state.error?.message,
      stack: this.state.error?.stack,
    }
    void copyToClipboard(JSON.stringify(blob, null, 2))
  }

  private openReport = (): void => {
    this.setState((state) => ({ reportOpen: true, reportSeq: state.reportSeq + 1 }))
  }

  render(): ReactNode {
    const { error, sent, reportFailed, reportSeq } = this.state
    if (!error) return this.props.children
    const t = i18n.t.bind(i18n)
    const missing = NOT_DOWNLOADED.test(error.message)
    const icon = missing ? CloudOff : TriangleAlert
    const title = t(missing ? 'pageError.title' : 'errors.boundary.title')
    const body = t(missing ? 'pageError.body' : 'errors.boundary.body')
    const action = (
      <>
        <Button onClick={() => window.location.reload()}>{t('errors.boundary.reload')}</Button>
        {!sent && !reportFailed && (
          <Button variant="secondary" onClick={this.openReport}>{t('feedback.entry.reportCrash')}</Button>
        )}
      </>
    )
    const details = (
      <div className="-mt-4 flex flex-col gap-2 text-xs text-muted-foreground">
        {sent && (
          <p role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-foreground">
            <span>{t('feedback.form.sent')}</span>
            <bdi dir="ltr" className="font-mono">{sent.ref}</bdi>
            {/* A full page load: the crashed tree is gone, so the app starts fresh on My feedback. */}
            <a href={`/feedback/${sent.id}`} className="font-medium text-primary-text underline-offset-4 hover:underline">
              {t('feedback.form.open')}
            </a>
          </p>
        )}
        <p className="flex flex-wrap items-center gap-x-3">
          <span>{t('app.title')} <bdi dir="ltr">{APP_VERSION}</bdi></span>
          <Button variant="link" size="sm" className="px-0" onClick={this.copyDiagnostic}>{t('errors.boundary.copyDiagnostic')}</Button>
        </p>
        {/* Mounted only once asked for, and fenced off: the crash screen must render even if the form cannot. */}
        {reportSeq > 0 && !reportFailed && (
          <ReportGuard onFail={() => this.setState({ reportFailed: true, reportOpen: false })}>
            <FeedbackDialog
              key={reportSeq}
              open={this.state.reportOpen}
              onOpenChange={(open) => this.setState({ reportOpen: open })}
              initialKind="problem"
              pathname={window.location.pathname}
              crashReportId={this.state.crashReportId}
              errorMessage={error.message.trim().slice(0, ERROR_MESSAGE_MAX).trim() || null}
              onSent={(next) => this.setState({ sent: next, reportOpen: false })}
            />
          </ReportGuard>
        )}
      </div>
    )
    if (this.props.inShell) {
      return <HelpPage icon={icon} title={title} body={body} topics={TOPICS} action={action}>{details}</HelpPage>
    }
    return (
      <div className="h-dvh overflow-y-auto bg-background">
        <main className={HELP_PAGE}>
          <HelpHeader icon={icon} title={title} body={body} alert>
            {action}
            <a className={buttonVariants({ variant: 'secondary' })} href="/">{t('helpPage.home')}</a>
            <a className={buttonVariants({ variant: 'secondary' })} href="/feedback/faq">{t('helpPage.help')}</a>
          </HelpHeader>
          {details}
          <section>
            <h2 className={HELP_HEADING}>{t('feedback.faq.title')}</h2>
            <div className="divide-y divide-border">
              {TOPICS.map((topic) => (
                <details key={topic}>
                  <summary className="min-h-12 cursor-pointer py-3 text-sm font-medium text-foreground">{t(`feedback.faq.${topic}.q`)}</summary>
                  <p className="max-w-prose pb-4 text-sm leading-relaxed text-muted-foreground">{t(`feedback.faq.${topic}.a`)}</p>
                </details>
              ))}
            </div>
          </section>
        </main>
      </div>
    )
  }
}
