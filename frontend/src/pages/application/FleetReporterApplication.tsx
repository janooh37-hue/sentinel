import { useEffect, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import type { SessionUser } from '@/lib/api'
import { copyToClipboard } from '@/lib/clipboard'
import { toast } from '@/lib/toast'
import { canOpenPapers } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIsMobile } from '@/lib/useIsMobile'
import { WordReportForm } from './InmateReporterApplication'

const REPORT_PATH = '/services/report'

/**
 * A fleet reporter's Services: the Report only. Its General Books come from the
 * vehicle pages (the maintenance request); the General Book form opens only to
 * revise one of them (`?revise=<id>`).
 */
export function FleetReporterApplication({ user, generalBookForm }: { user: SessionUser; generalBookForm: ReactNode }): React.JSX.Element {
  const { t } = useTranslation()
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const isMobile = useIsMobile()
  const { slug } = useParams<{ slug?: string }>()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const canCreate = has('documents.generate') && canOpenPapers(has)
  const canReviseGeneralBook = canCreate && has('books.service.General Book') && /^\d+$/.test(searchParams.get('revise') ?? '')
  const canReport = canCreate && has('books.service.Report')
  const allowed = capabilitiesLoading || !slug || (slug === 'general_book' && canReviseGeneralBook) || (slug === 'report' && canReport)

  useEffect(() => {
    if (!allowed) navigate('/services', { replace: true })
  }, [allowed, navigate])

  if (slug === 'general_book' && canReviseGeneralBook) return <>{generalBookForm}</>
  if (slug === 'report' && canReport && !isMobile) {
    return <WordReportForm user={user} onBack={() => navigate('/services')} />
  }

  const canCopy = isMobile && canReport &&
    (navigator.clipboard?.writeText || document.queryCommandSupported?.('copy'))

  const copyReportLink = async (): Promise<void> => {
    const copied = await copyToClipboard(new URL(REPORT_PATH, window.location.origin).href)
    if (copied) toast.success(t('application.fleetReporter.reportLinkCopied'))
    else toast.error(t('common.copyFailed'))
  }

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-5xl flex-1 px-4 pb-10 pt-6 sm:px-8">
        <header className="mb-5">
          <div className="text-[0.75em] font-medium uppercase tracking-[0.18em] text-muted-foreground">{t('application.eyebrow')}</div>
          <h1 className="mt-1 text-[1.7em] font-bold tracking-tight text-foreground">{t('application.servicesTitle')}</h1>
        </header>
        <div className="grid gap-3 sm:grid-cols-2">
          {canReport && (isMobile ? (
            <section className="min-w-0 rounded-2xl border border-hairline bg-surface p-5 text-foreground">
              <h2 className="text-lg font-semibold">{t('application.inmateReporter.reportTitle')}</h2>
              <p className="mt-1 text-sm">{t('application.fleetReporter.desktopHandoff')}</p>
              {canCopy && (
                <Button
                  type="button"
                  variant="outline"
                  className="mt-3 h-auto min-h-11 max-w-full whitespace-normal py-2 leading-snug"
                  onClick={() => void copyReportLink()}
                >
                  {t('application.fleetReporter.copyReportLink')}
                </Button>
              )}
            </section>
          ) : (
            <button type="button" onClick={() => navigate(REPORT_PATH)} className="rounded-2xl border border-hairline bg-surface p-5 text-start hover:border-primary">
              <span className="block text-lg font-semibold">{t('application.inmateReporter.reportTitle')}</span>
              <span className="mt-1 block text-sm text-muted-foreground">{t('application.fleetReporter.reportDescription')}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
