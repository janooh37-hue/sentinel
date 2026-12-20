import { useId, useState, type ReactNode, type RefObject } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { api, apiErrorMessage, type BookRead } from '@/lib/api'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { POST_BOOK_LIMIT, POST_DEPARTMENT_LIMIT, POST_PEOPLE_LIMIT, postComposeName } from './PostComposeDraft'
import { departmentLabel } from '../org/directory'
import type { PostLink, PostPerson } from './postApi'
import type { RouteDirectory } from './PostRoutePreview'

interface PickerProps {
  onClose: () => void
  returnFocusRef: RefObject<HTMLButtonElement | null>
}

function PickerFrame({
  title,
  description,
  searchLabel,
  search,
  onSearch,
  onClose,
  returnFocusRef,
  children,
  footer,
}: PickerProps & {
  title: string
  description: string
  searchLabel: string
  search: string
  onSearch: (value: string) => void
  children: ReactNode
  footer?: ReactNode
}): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.compose' })
  const searchId = useId()
  return (
    <DialogRoot
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        returnFocusRef={returnFocusRef}
        className="max-h-[min(38rem,calc(100dvh-2rem-var(--safe-top)-var(--safe-bottom)))]"
      >
        <header className="shrink-0 border-b border-border p-4 sm:p-5">
          <DialogTitle className="pe-12">{title}</DialogTitle>
          <DialogDescription className="mt-1">{description}</DialogDescription>
          <label htmlFor={searchId} className="sr-only">
            {searchLabel}
          </label>
          <div className="relative mt-3">
            <Search
              className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              id={searchId}
              type="search"
              dir="auto"
              value={search}
              placeholder={searchLabel}
              className="min-h-11 px-9 text-base"
              onChange={(event) => onSearch(event.target.value)}
            />
          </div>
        </header>
        <div className="min-h-24 flex-1 overflow-y-auto overscroll-contain px-2 py-2 sm:px-3">{children}</div>
        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-2 sm:px-5">
          {footer}
          <Button type="button" variant="outline" onClick={onClose}>
            {t('done')}
          </Button>
        </footer>
      </DialogContent>
    </DialogRoot>
  )
}

function PickRow({
  selected,
  disabled,
  name,
  detail,
  onClick,
}: {
  selected: boolean
  disabled: boolean
  name: string
  detail?: string | null
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-11 w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-start text-sm hover:bg-surface-tinted aria-pressed:bg-primary-soft disabled:opacity-60"
    >
      <span className="min-w-0 wrap-anywhere">
        <bdi className="font-medium">{name}</bdi>
        {detail && <bdi className="block text-xs text-muted-foreground">{detail}</bdi>}
      </span>
      {selected && <Check className="size-4 shrink-0 text-primary" aria-hidden />}
    </button>
  )
}

function PickerFailure({ cause, retry }: { cause: unknown; retry: () => void }): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.compose' })
  return (
    <div className="space-y-2 px-3 py-2">
      <p role="alert" className="text-sm text-destructive">
        {apiErrorMessage(cause)}
      </p>
      <Button type="button" variant="outline" onClick={retry}>
        {t('retry')}
      </Button>
    </div>
  )
}

export function PostComposePeoplePicker({
  excludedId,
  directory,
  recipients,
  departments,
  allowedIds,
  allowedDepartments,
  onPeople,
  onDepartment,
  ...props
}: PickerProps & {
  excludedId: number | undefined
  directory: RouteDirectory
  recipients: PostPerson[]
  departments: string[]
  allowedIds?: ReadonlySet<number>
  allowedDepartments: string[]
  onPeople: (people: PostPerson[]) => void
  onDepartment: (department: string) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.post.compose' })
  const { t: routingT } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.recipients' })
  const [search, setSearch] = useState('')
  const [shown, setShown] = useState(40)
  const needle = search.trim().toLocaleLowerCase()
  const match = (value?: string | null) => value?.toLocaleLowerCase().includes(needle) ?? false
  const selected = new Set(recipients.map(({ id }) => id))
  const atLimit = selected.size >= POST_PEOPLE_LIMIT
  const label = (department: string) => departmentLabel(directory, department, i18n.language)
  const matchingDepartments = allowedDepartments.filter((department) => !needle || match(department) || match(label(department)))
  const people = directory.people.filter((person) => (
    person.id !== excludedId &&
    (allowedIds === undefined || allowedIds.has(person.id)) &&
    (!needle ||
      [person.name, person.name_ar, person.employee_id, person.position, person.position_ar].some(match) ||
      person.departments.some((department) => match(department) || match(label(department)))
    )
  ))
  const matchingPosition = needle ? people.filter(({ position, position_ar }) => match(position) || match(position_ar)) : []
  const additional = matchingPosition.filter(({ id }) => !selected.has(id))
  return (
    <PickerFrame
      {...props}
      title={routingT('title')}
      description={routingT('help')}
      searchLabel={routingT('search')}
      search={search}
      onSearch={(value) => {
        setSearch(value)
        setShown(40)
      }}
      footer={atLimit && <p className="me-auto text-sm text-muted-foreground">{t('peopleLimit', { max: POST_PEOPLE_LIMIT })}</p>}
    >
      {matchingDepartments.length > 0 && (
        <section className="mb-2 border-b border-hairline pb-2">
          <h3 className="px-3 py-1.5 text-xs font-semibold text-muted-foreground">{routingT('departments')}</h3>
          <ul>
            {matchingDepartments.map((department) => (
              <li key={department}>
                <PickRow
                  name={label(department)}
                  selected={departments.includes(department)}
                  disabled={departments.length >= POST_DEPARTMENT_LIMIT && !departments.includes(department)}
                  onClick={() => onDepartment(department)}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
      {people.length > 0 && (
        <section>
          <div className="flex flex-wrap items-center justify-between gap-x-2 px-3">
            <h3 className="py-1.5 text-xs font-semibold text-muted-foreground">{routingT('people')}</h3>
            {matchingPosition.length > 1 && additional.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11"
                disabled={recipients.length + additional.length > POST_PEOPLE_LIMIT}
                onClick={() => onPeople([...recipients, ...additional])}
              >
                {routingT('allByDesignation', { count: additional.length })}
              </Button>
            )}
          </div>
          <ul className="divide-y divide-hairline">
            {people.slice(0, shown).map((person) => (
              <li key={person.id}>
                <PickRow
                  name={postComposeName(person, i18n.language)}
                  detail={[
                    person.employee_id,
                    postComposeName({ id: person.id, name: person.position ?? '', name_ar: person.position_ar ?? null }, i18n.language),
                    person.departments.map(label).join(' / '),
                  ].filter(Boolean).join(' · ')}
                  selected={selected.has(person.id)}
                  disabled={atLimit && !selected.has(person.id)}
                  onClick={() => onPeople(selected.has(person.id) ? recipients.filter(({ id }) => id !== person.id) : [...recipients, person])}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
      {people.length === 0 && matchingDepartments.length === 0 && (
        <p className="px-3 py-2 text-sm text-muted-foreground">{routingT('empty')}</p>
      )}
      {people.length > shown && (
        <Button type="button" variant="ghost" className="mt-2 min-h-11" onClick={() => setShown((count) => count + 40)}>
          {t('showMore')}
        </Button>
      )}
    </PickerFrame>
  )
}

const PAGE_SIZE = 30

export function PostComposeBookPicker({
  me,
  links,
  onToggle,
  ...props
}: PickerProps & {
  me: number | undefined
  links: PostLink[]
  onToggle: (book: BookRead) => void
}): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.compose' })
  const [search, setSearch] = useState('')
  const [offset, setOffset] = useState(0)
  const needle = search.trim()
  const query = useDebouncedValue(needle, 250)
  const settling = needle !== query
  const selected = new Set(links.map(({ book_id }) => book_id))
  const atLimit = links.length >= POST_BOOK_LIMIT
  const books = useQuery({
    queryKey: ['book-post', 'compose-books', me, query, offset],
    queryFn: () => api.listBooks({ q: query || undefined, limit: PAGE_SIZE, offset }),
    enabled: !settling,
  })
  // The list API also returns assigned-revision projections. Those are not
  // sources the sender can link as books; never show them in this picker.
  const choices = books.data?.items.filter((book) => book.access_scope === 'full' && book.deleted_at === null) ?? []
  const nextPage = books.data !== undefined && offset + PAGE_SIZE < books.data.total
  const loading = settling || books.isFetching || books.isPending
  return (
    <PickerFrame
      {...props}
      title={t('linkBooks')}
      description={t('booksHint', { max: POST_BOOK_LIMIT })}
      searchLabel={t('findBooks')}
      search={search}
      onSearch={(value) => {
        setSearch(value)
        setOffset(0)
      }}
      footer={
        <>
          {atLimit && (
            <p className="basis-full text-sm text-muted-foreground">{t('booksLimit', { max: POST_BOOK_LIMIT })}</p>
          )}
          {(offset > 0 || nextPage) && (
            <div className="me-auto flex flex-wrap gap-1">
              <Button
                type="button"
                variant="ghost"
                disabled={offset === 0 || loading}
                onClick={() => setOffset(offset - PAGE_SIZE)}
              >
                {t('previous')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={!nextPage || loading}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                {t('next')}
              </Button>
            </div>
          )}
        </>
      }
    >
      {loading ? (
        <p role="status" className="px-3 py-2 text-sm text-muted-foreground">
          {t('loadingBooks')}
        </p>
      ) : books.isError ? (
        <PickerFailure
          cause={books.error}
          retry={() => {
            void books.refetch()
          }}
        />
      ) : choices.length === 0 ? (
        <p className="px-3 py-2 text-sm text-muted-foreground">{t('noBooks')}</p>
      ) : (
        <ul className="divide-y divide-border">
          {choices.map((book) => (
            <li key={book.id}>
              <PickRow
                name={book.subject || book.ref_number}
                detail={book.subject ? book.ref_number : null}
                selected={selected.has(book.id)}
                disabled={atLimit && !selected.has(book.id)}
                onClick={() => onToggle(book)}
              />
            </li>
          ))}
        </ul>
      )}
    </PickerFrame>
  )
}
