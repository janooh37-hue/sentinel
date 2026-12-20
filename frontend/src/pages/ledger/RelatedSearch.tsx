import { useQuery } from '@tanstack/react-query'
import { ArrowRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { api, request } from '@/lib/api'
import { useAuth } from '@/lib/authContext'

/** A count in the other workspace, without fetching or opening its readers. */
export function RelatedSearch({ target, query }: { target: 'department' | 'records'; query: string }) {
  const { t } = useTranslation()
  const { user } = useAuth()
  const result = useQuery({
    queryKey: ['ledger-related', target, user?.id, query],
    queryFn: async ({ signal }) => {
      if (target === 'records') return (await api.listBooks({ inbox: 'any', q: query, limit: 1 })).total
      const params = new URLSearchParams({ scope: 'all', q: query, limit: '1' })
      return (await request<{ total: number }>('GET', `/book-post?${params}`, undefined, signal)).total
    },
    gcTime: 0,
    retry: false,
  })
  return <Link to={`?tab=books&workspace=${target}`} state={{ ledgerFind: query }}
    className="inline-flex min-h-11 shrink-0 items-center gap-2 px-3 text-sm font-medium text-primary hover:underline">
    {t(target === 'records' ? 'ledger.desk.allRecords' : 'ledger.desk.allMail')}
    {result.data !== undefined && <span className="tabular-nums">{result.data}</span>}
    <ArrowRight className="size-4 rtl:rotate-180" aria-hidden />
  </Link>
}
