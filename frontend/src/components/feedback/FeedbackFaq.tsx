import { ChevronDown, Search } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useAuth } from '@/lib/authContext'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useCapabilities } from '@/lib/useCapabilities'

import { faqWords, normalizeFaq, suggestAnswer } from './faqAssistant'

const topics = ['records', 'send', 'lock', 'alerts', 'images', 'reply', 'reopen'] as const

export function FeedbackFaq({ search, onSearch }: {
  search: string
  onSearch: (value: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { has } = useCapabilities()
  const recordHelp = !!user && !scopedRoleOf(user) && has('books.view')
  const [assisting, setAssisting] = useState(false)
  const words = faqWords(search).map((word) => word.length > 3 ? word.replace(/ه$/, '') : word)
  const entries = topics
    .filter((topic) => recordHelp || (topic !== 'records' && topic !== 'send'))
    .map((topic) => ({ topic, question: t(`feedback.faq.${topic}.q`), answer: t(`feedback.faq.${topic}.a`) }))
  const suggestion = assisting ? suggestAnswer(search, entries) : undefined
  const results = !assisting && words.length ? entries.filter(({ question, answer }) => {
    const text = normalizeFaq(`${question} ${answer}`)
    return words.every((word) => text.includes(word))
  }) : entries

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
          {suggestion ? (
            <>
              <h3 className="mb-2 font-medium text-foreground">{suggestion.question}</h3>
              <p className="text-muted-foreground">{suggestion.answer}</p>
            </>
          ) : t('feedback.faq.unknown')}
        </div>
      ) : results.length === 0 ? (
        <p role="status" className="py-3 text-sm text-muted-foreground">{t('feedback.faq.empty')}</p>
      ) : (
        <div className="divide-y divide-border">
          {results.map(({ topic, question, answer }) => (
            <details key={topic} className="group">
              <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 py-3 text-sm font-medium text-foreground hover:text-primary-text [&::-webkit-details-marker]:hidden">
                {question}
                <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
              </summary>
              <p className="max-w-prose pb-4 pe-4 text-sm leading-relaxed text-muted-foreground">{answer}</p>
            </details>
          ))}
        </div>
      )}
    </section>
  )
}
