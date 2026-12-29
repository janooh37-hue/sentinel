/**
 * LookupHeroCards — directory shortcuts rendered inside the navy
 * EmployeeSearchHero band (passes them as `children`):
 *
 *   1. آخر الملفات المفتوحة — Recently-opened employee chips (hidden when
 *      localStorage has no recents).
 *   2. وثائق تنتهي قريباً   — Soon-expiring documents: count badge + top-2
 *      rows sorted by days_remaining ascending; footer link → /expiry.
 *   3. ملفات ناقصة البيانات  — Data-gap summary: completeness badge +
 *      localized top-missing field labels; CTA opens the first incomplete profile.
 */
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { courseName, trainingHref } from '@/lib/training'
import { useCapabilities } from '@/lib/useCapabilities'
import { getRecentEmployees } from '@/lib/employeeRecents'
import { pickEmployeeName } from '@/lib/employeeName'
import { failedWithoutData } from '@/lib/queryFailure'

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** First two characters of `name` — used for avatar initials. */
function twoChars(name: string): string {
  return name.slice(0, 2)
}

// ─── Shared shortcut section ──────────────────────────────────────────────────

function HCard({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="min-w-0 rounded-lg bg-white/[.07] p-3">
      {children}
    </div>
  )
}

// ─── Card header row ──────────────────────────────────────────────────────────

function HCardHead({
  icon,
  title,
  badge,
  badgeTestId,
  warn = false,
}: {
  icon: React.ReactNode
  title: string
  badge?: number | null
  badgeTestId?: string
  warn?: boolean
}): React.JSX.Element {
  return (
    <div className="mb-2 flex items-center gap-2">
      <span aria-hidden className="shrink-0 text-white/80">{icon}</span>
      <h2 className="text-sm font-semibold">{title}</h2>
      {badge != null && badge > 0 && (
        <span
          data-testid={badgeTestId}
          className={`ms-auto rounded-full px-2 py-[1px] font-mono text-[11px] font-bold ${
            warn
              ? 'bg-amber-400/[.18] text-amber-400'
              : 'bg-white/[.12] opacity-[.9]'
          }`}
        >
          {badge}
        </span>
      )}
    </div>
  )
}

// ─── Chip button (shared by recents + expiry rows) ───────────────────────────

function Chip({
  onClick,
  avatar,
  label,
  meta,
  metaWarn = false,
}: {
  onClick: () => void
  avatar: string
  label: string
  meta?: string
  metaWarn?: boolean
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-start text-white hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-white pointer-coarse:min-h-11"
    >
      <span
        aria-hidden
        className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-full bg-white/[.15] text-[10.5px] font-bold"
      >
        {avatar}
      </span>
      <bdi className="min-w-0 flex-1 truncate text-[0.82em] font-medium">{label}</bdi>
      {meta != null && (
        <span
          dir="auto"
          className={`shrink-0 text-xs font-medium tabular-nums ${
            metaWarn ? 'text-amber-400' : 'font-mono text-white/80'
          }`}
        >
          {meta}
        </span>
      )}
    </button>
  )
}

// ─── SVG icons ────────────────────────────────────────────────────────────────

const ClockIcon = (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
  >
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 3" />
  </svg>
)

const WarningIcon = (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
  >
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
    <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
  </svg>
)

const PersonIcon = (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
  >
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21c0-4 4-6 8-6s8 2 8 6" />
  </svg>
)

// ─── Props ────────────────────────────────────────────────────────────────────

interface Props {
  /** Open a recently viewed employee's activity on the lookup page. */
  onSelectRecent: (id: string) => void
  /** Open the profile directly from an expiry row or the gaps CTA. */
  onOpenProfile: (id: string) => void
  /**
   * An optional fourth card (Attendance). Rendered first so the live signal leads.
   */
  extraCard?: React.ReactNode
}

// ─── Component ────────────────────────────────────────────────────────────────

export function LookupHeroCards({ onSelectRecent, onOpenProfile, extraCard }: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const navigate = useNavigate()
  const { has } = useCapabilities()
  const canViewExpiry = has('expiry.view')

  // ── Recents (synchronous — localStorage) ─────────────────────────────────
  const recents = getRecentEmployees(3)

  // ── Expiring documents ────────────────────────────────────────────────────
  const expiryQuery = useQuery({
    queryKey: ['expiry', 90] as const,
    queryFn: () => api.getExpiry(90),
    enabled: canViewExpiry,
    staleTime: 60_000,
  })

  const allExpiry = failedWithoutData(expiryQuery) ? [] : expiryQuery.data ?? []
  const sortedExpiry = [...allExpiry].sort((a, b) => a.days_remaining - b.days_remaining)
  const topExpiry = sortedExpiry.slice(0, 2)
  const expiryCount = allExpiry.length

  // ── Completeness / data gaps ──────────────────────────────────────────────
  const completenessQuery = useQuery({
    queryKey: ['employees-completeness'] as const,
    queryFn: () => api.getEmployeesCompleteness(),
    staleTime: 60_000,
  })

  const completeness = completenessQuery.isError ? null : completenessQuery.data ?? null
  const incompleteCount = completeness?.incomplete ?? 0
  const firstIncompleteId = completeness?.first_incomplete_id ?? null

  // Resolve field labels and join with a locale-appropriate separator
  const fieldLabels =
    completeness?.top_missing.map((m) => t(`employee.field.${m.field}`)) ?? []
  const separator = lang === 'ar' ? '، ' : ', '
  const joinedFields = fieldLabels.join(separator)

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div className="mt-4 grid grid-cols-1 gap-3 text-start sm:grid-cols-[repeat(auto-fit,minmax(15rem,1fr))]">
      {extraCard}
      {/* ── Card 1: Recently-opened files ──────────────────────────────────
          Hidden entirely when localStorage has no recents. */}
      {recents.length > 0 && (
        <HCard>
          <HCardHead icon={ClockIcon} title={t('employees.lookup.recentTitle')} />
          <div className="flex flex-col gap-1.5">
            {recents.map((emp) => {
              const name = pickEmployeeName(emp, lang)
              return (
                <Chip
                  key={emp.id}
                  onClick={() => onSelectRecent(emp.id)}
                  avatar={twoChars(name)}
                  label={name}
                  meta={emp.id}
                />
              )
            })}
          </div>
        </HCard>
      )}

      {/* ── Card 2: Soon-expiring documents ──────────────────────────────── */}
      {canViewExpiry ? (
        <HCard>
          <HCardHead
            icon={WarningIcon}
            title={t('employees.lookup.expiryTitle')}
            badge={expiryCount}
            badgeTestId="expiry-count"
            warn
          />

          {topExpiry.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {topExpiry.map((item) => {
                const name = pickEmployeeName(
                  { name_en: item.name_en, name_ar: item.name_ar },
                  lang,
                )
                const docLabel = item.course_name ? courseName(t, item.course_name) : t(`expiry.docType.${item.doc_type}`)
                return (
                  <Chip
                    key={`${item.employee_id}-${item.doc_type}-${item.course_id ?? ''}`}
                    onClick={() => item.course_id == null ? onOpenProfile(item.employee_id) : void navigate(trainingHref({ course_id: item.course_id }))}
                    avatar={twoChars(name)}
                    label={`${name} — ${docLabel}`}
                    meta={t('employees.lookup.daysLeft', { count: item.days_remaining })}
                    metaWarn
                  />
                )
              })}
            </div>
          ) : (
            <p className="text-sm text-white/85" role={failedWithoutData(expiryQuery) ? 'alert' : 'status'}>
              {t(failedWithoutData(expiryQuery) ? 'common.loadError' : expiryQuery.isPending ? 'common.loading' : 'employees.lookup.expiryNone')}
            </p>
          )}

          <div className="mt-[10px]">
            <Link
              to="/expiry"
              className="inline-flex items-center text-sm font-semibold text-white/90 hover:underline focus-visible:ring-2 focus-visible:ring-white pointer-coarse:min-h-11"
            >
              {t('employees.lookup.expiryViewAll')}
            </Link>
          </div>
        </HCard>
      ) : null}

      {/* ── Card 3: Data-gap summary ──────────────────────────────────────── */}
      <HCard>
        <HCardHead
          icon={PersonIcon}
          title={t('employees.lookup.gapsTitle')}
          badge={incompleteCount > 0 ? incompleteCount : null}
          badgeTestId="gaps-count"
          warn
        />

        {completeness != null ? (
          incompleteCount === 0 ? (
            <p className="text-sm text-white/85">{t('employees.lookup.gapsNone')}</p>
          ) : joinedFields && (
            <p className="text-sm leading-relaxed text-white/85">
              {t('employees.lookup.gapsSummary', { fields: joinedFields })}
            </p>
          )
        ) : (
          <p className="text-sm text-white/85" role={completenessQuery.isError ? 'alert' : 'status'}>
            {t(completenessQuery.isError ? 'common.loadError' : 'common.loading')}
            {completenessQuery.isError && (
              <button type="button" className="ms-2 font-semibold underline pointer-coarse:min-h-11" onClick={() => void completenessQuery.refetch()}>
                {t('common.retry')}
              </button>
            )}
          </p>
        )}

        {firstIncompleteId != null && (
          <div className="mt-[10px]">
            <button
              type="button"
              onClick={() => onOpenProfile(firstIncompleteId)}
              className="cursor-pointer text-sm font-semibold text-white/90 hover:underline focus-visible:ring-2 focus-visible:ring-white pointer-coarse:min-h-11"
            >
              {t('employees.lookup.gapsCta')}
            </button>
          </div>
        )}
      </HCard>
    </div>
  )
}
