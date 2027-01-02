import { useQuery } from '@tanstack/react-query'
import { ChevronDown, Search } from 'lucide-react'
import { useContext, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { AppLockContext } from '@/lib/appLockContext'
import { useAuth } from '@/lib/authContext'
import { FEEDBACK_SOLUTIONS_KEY, feedbackApi } from '@/lib/feedback'
import { canOpenPapers } from '@/lib/paperAccess'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useCapabilities } from '@/lib/useCapabilities'

import { faqWords, normalizeFaq, suggestAnswers, type Topic } from './faqAssistant'

const topics: readonly Topic[] = ['records', 'send', 'lock', 'alerts', 'images', 'reply', 'reopen', 'page', 'work', 'load', 'unsaved']
const NO_TOPICS: readonly Topic[] = []

interface Article {
  key: string
  topic?: Topic
  label?: string
  question: string
  alternate?: string
  answer: string
  index: string
}

export function FeedbackFaq({ search, onSearch, lead = NO_TOPICS }: {
  search: string
  onSearch: (value: string) => void
  /** Topics listed before everything else. Pass a stable array. */
  lead?: readonly Topic[]
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const locked = useContext(AppLockContext)
  const { user } = useAuth()
  const { has } = useCapabilities()
  const recordHelp = !!user && !scopedRoleOf(user) && canOpenPapers(has)
  const [assisting, setAssisting] = useState(false)
  const words = faqWords(search).map((word) => word.length > 3 ? word.replace(/ه$/, '') : word)
  const solutions = useQuery({
    queryKey: FEEDBACK_SOLUTIONS_KEY,
    queryFn: feedbackApi.solutions,
    enabled: !locked,
    gcTime: 0,
    refetchInterval: locked ? false : 30_000,
    retry: false,
  })
  const published = locked || solutions.isError ? undefined : solutions.data
  const entries = useMemo(() => {
    const articles: Article[] = []
    for (const item of published ?? []) {
      articles.push({
        key: `solution-${item.id}`,
        label: t(item.kind === 'problem' ? 'feedback.faq.solved' : 'feedback.faq.answered'),
        question: ar ? item.question_ar : item.question_en,
        alternate: ar ? item.question_en : item.question_ar,
        answer: ar ? item.answer_ar : item.answer_en,
        index: normalizeFaq(`${item.question_ar} ${item.question_en} ${item.answer_ar} ${item.answer_en}`),
      })
    }
    for (const topic of topics) {
      if (!recordHelp && (topic === 'records' || topic === 'send')) continue
      const question = t(`feedback.faq.${topic}.q`)
      const answer = t(`feedback.faq.${topic}.a`)
      articles.push({ key: topic, topic, question, answer, index: normalizeFaq(`${question} ${answer}`) })
    }
    const leads = (article: Article): boolean => article.topic !== undefined && lead.includes(article.topic)
    return [...articles.filter(leads), ...articles.filter((article) => !leads(article))]
  }, [ar, lead, published, recordHelp, t])
  const suggestions = assisting ? suggestAnswers(search, entries) : []
  const results = !assisting && words.length
    ? entries.filter(({ index }) => words.every((word) => index.includes(word)))
    : entries

  return (
    <section className="flex flex-col gap-3" aria-label={t('feedback.faq.title')}>
      <div className="relative">
        <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          aria-label={t('feedback.faq.search')}
          placeholder={t('feedback.faq.search')}
          dir={search ? 'auto' : undefined}
          className="h-11 px-10"
          autoComplete="off"
          spellCheck={false}
          maxLength={240}
          value={search}
          onChange={(event) => {
            setAssisting(false)
            onSearch(event.target.value)
          }}
        />
      </div>
      {solutions.isError && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span>{t('feedback.faq.unavailable')}</span>
          <Button type="button" variant="link" disabled={solutions.isFetching || locked} onClick={() => void solutions.refetch()}>
            {t('feedback.mine.retry')}
          </Button>
        </div>
      )}
      {words.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 flex-[1_1_12rem] text-xs leading-relaxed text-muted-foreground">{t('feedback.faq.local')}</p>
          <Button type="button" variant="secondary" className="min-h-11" onClick={() => setAssisting(!assisting)}>
            {t(assisting ? 'feedback.faq.results' : 'feedback.faq.assist')}
          </Button>
        </div>
      )}
      {assisting ? (
        <div role="status" className="max-w-prose border-t border-border py-3 text-sm leading-relaxed">
          {suggestions.length ? suggestions.map((suggestion) => (
            <div key={suggestion.key} className="not-first:mt-4">
              {suggestion.label && <span className="text-xs font-medium text-primary-text">{suggestion.label}</span>}
              <h3 className="mb-2 font-medium text-foreground [overflow-wrap:anywhere]">{suggestion.question}</h3>
              <p className="whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{suggestion.answer}</p>
            </div>
          )) : t(solutions.isPending ? 'feedback.faq.loading' : 'feedback.faq.unknown')}
        </div>
      ) : results.length === 0 ? (
        <p role="status" className="py-3 text-sm text-muted-foreground">{t(solutions.isPending ? 'feedback.faq.loading' : 'feedback.faq.empty')}</p>
      ) : (
        <div className="divide-y divide-border">
          {results.map(({ key, label, question, answer }) => (
            <details key={key} className="group">
              <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 py-3 text-sm font-medium text-foreground hover:text-primary-text [&::-webkit-details-marker]:hidden">
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {label && <span className="mb-1 block text-xs text-primary-text">{label}</span>}
                  <span>{question}</span>
                </span>
                <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
              </summary>
              <p className="max-w-prose whitespace-pre-wrap pb-4 pe-4 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{answer}</p>
            </details>
          ))}
        </div>
      )}
    </section>
  )
}
