import { ChevronDown, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Input } from '@/components/ui/input'

const topics = ['records', 'send', 'lock', 'alerts', 'images', 'reply', 'reopen'] as const

function normalizeFaq(text: string): string {
  return text.toLowerCase()
    .replace(/ـ|\p{M}/gu, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
}

function faqWords(text: string): string[] {
  const terms = normalizeFaq(text).match(/[\p{L}\p{N}]+/gu) ?? []
  return terms.map((term) => term.replace(/^(?:[وفبك]?ال|لل)(?=\p{Script=Arabic}{2})/u, ''))
}

export function FeedbackFaq({ search, onSearch, recordHelp }: {
  search: string
  onSearch: (value: string) => void
  recordHelp: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const words = faqWords(search).map((word) => word.length > 3 ? word.replace(/ه$/, '') : word)
  const entries = topics
    .filter((topic) => recordHelp || (topic !== 'records' && topic !== 'send'))
    .map((topic) => ({ topic, question: t(`feedback.faq.${topic}.q`), answer: t(`feedback.faq.${topic}.a`) }))
  const results = words.length ? entries.filter(({ question, answer }) => {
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
          onChange={(event) => onSearch(event.target.value)}
        />
      </div>
      {results.length === 0 && <p role="status" className="py-3 text-sm text-muted-foreground">{t('feedback.faq.empty')}</p>}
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
    </section>
  )
}
