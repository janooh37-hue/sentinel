import { searchKey } from '@/lib/searchKey'
import { useId, useMemo, useRef, useState } from 'react'
import {
  AppWindow,
  BookOpenText,
  Boxes,
  CalendarDays,
  CalendarRange,
  Car,
  Check,
  ChevronDown,
  ClipboardList,
  FileText,
  GraduationCap,
  HardHat,
  Hourglass,
  Info,
  Mail,
  MapPin,
  Megaphone,
  MessagesSquare,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  Shirt,
  SquarePen,
  TriangleAlert,
  Users,
  type LucideIcon,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/ui/empty-state'
import { ServiceArtwork } from '@/components/ui/service-artwork'
import type { CapabilityRead, TemplateMeta } from '@/lib/api'
import { FRIDAY_DUTY_MANAGE_CAP, FRIDAY_DUTY_VIEW_CAP } from '@/lib/fridayDutyAccess'
import { canOpenPapers } from '@/lib/paperAccess'
import {
  buildPermissionGroups,
  GENERATE_CAP,
  groupCapabilities,
  mainSwitchChanges,
  permissionChange,
  recordCategoryCap,
  serviceCap,
  serviceRecordsCap,
  writeCategoryCap,
  type AccessState,
  type PermissionChange,
  type PermissionGroup,
} from '@/lib/permissionGroups'
import { localizeCapability } from '@/lib/useCapabilityCatalog'
import { cn } from '@/lib/utils'
import { artworkForTemplate } from '@/pages/application/formEmoji'

const GROUP_ICONS: Readonly<Record<string, LucideIcon>> = {
  booksLedger: MessagesSquare,
  generalBook: SquarePen,
  records: BookOpenText,
  email: Mail,
  services: FileText,
  employees: Users,
  expiry: Hourglass,
  leaves: CalendarDays,
  timesheet: CalendarRange,
  duty: MapPin,
  training: GraduationCap,
  violations: TriangleAlert,
  inmateStatistics: ClipboardList,
  permits: ShieldCheck,
  vehicles: Car,
  store: Boxes,
  uniform: Shirt,
  armory: Shield,
  messages: Megaphone,
  settings: Settings,
  app: AppWindow,
  more: HardHat,
}

const FOCUS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-surface'

/** Stays focusable while a write settles, so the keyboard position is never lost. */
function PermissionSwitch({
  checked,
  label,
  describedBy,
  blocked,
  onChange,
}: {
  checked: boolean
  label: string
  describedBy?: string
  blocked: boolean
  onChange: (checked: boolean) => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      aria-disabled={blocked}
      onClick={() => {
        if (!blocked) onChange(!checked)
      }}
      className={cn('grid min-h-11 min-w-12 shrink-0 place-items-center rounded-md', FOCUS, blocked && 'cursor-not-allowed opacity-60')}
    >
      <span
        aria-hidden
        className={cn(
          'inline-flex h-6 w-11 items-center rounded-full px-0.5 transition-colors motion-reduce:transition-none',
          checked ? 'bg-primary' : 'bg-muted-foreground/45',
        )}
      >
        <span
          className={cn(
            'h-5 w-5 rounded-full bg-white shadow transition-transform motion-reduce:transition-none',
            checked && 'translate-x-5 rtl:-translate-x-5',
          )}
        />
      </span>
    </button>
  )
}

interface Choice<T extends string> {
  value: T
  label: string
}

function ChoiceRow<T extends string>({
  label,
  hint,
  artwork,
  choices,
  value,
  blocked,
  describedBy,
  changed,
  onSelect,
}: {
  label: string
  hint?: string
  artwork?: React.ReactNode
  choices: readonly Choice<T>[]
  value: T
  blocked: boolean
  describedBy?: string
  changed: boolean
  onSelect: (value: T) => void
}): React.JSX.Element {
  const nameId = useId()
  const groupRef = useRef<HTMLDivElement>(null)
  // Arrow keys walk the choices (mirrored in RTL); choosing stays a separate act because it saves.
  const moveFocus = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl'
    const steps: Record<string, number> = {
      ArrowDown: 1,
      ArrowUp: -1,
      ArrowRight: rtl ? -1 : 1,
      ArrowLeft: rtl ? 1 : -1,
    }
    const step = steps[event.key]
    const radios = Array.from(groupRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [])
    const index = radios.indexOf(document.activeElement as HTMLButtonElement)
    if (step === undefined || index === -1) return
    event.preventDefault()
    radios[(index + step + radios.length) % radios.length]?.focus()
  }
  return (
    <div className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center">
      <span className="flex min-w-0 flex-1 items-center gap-2.5">
        {artwork}
        <span className="min-w-0">
          <bdi id={nameId} dir="auto" className="block text-sm font-medium text-foreground [overflow-wrap:anywhere]">
            {label}
          </bdi>
          {hint ? <span className="block text-xs leading-relaxed text-muted-foreground">{hint}</span> : null}
          {changed ? <ChangedMark /> : null}
        </span>
      </span>
      <div
        ref={groupRef}
        role="radiogroup"
        aria-labelledby={nameId}
        aria-describedby={describedBy}
        onKeyDown={moveFocus}
        className="flex shrink-0 flex-wrap gap-1 rounded-lg bg-surface-tinted p-1"
      >
        {choices.map((choice) => {
          const selected = choice.value === value
          return (
            <button
              key={choice.value}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              aria-disabled={blocked}
              onClick={() => {
                if (!blocked && !selected) onSelect(choice.value)
              }}
              className={cn(
                'inline-flex min-h-9 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors motion-reduce:transition-none max-sm:min-h-11',
                FOCUS,
                selected ? 'bg-surface text-primary shadow-sm ring-1 ring-border' : 'text-muted-foreground hover:text-foreground',
                blocked && 'cursor-not-allowed opacity-60',
              )}
            >
              {selected ? <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.4} aria-hidden /> : null}
              {choice.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function ChangedMark(): React.JSX.Element {
  const { t } = useTranslation()
  return <span className="text-xs text-warning">{t('access.permissions.changed')}</span>
}

type ServiceState = 'full' | 'records' | 'hidden'
type FridayState = 'manage' | 'view' | 'hidden'

interface EditorProps {
  access: AccessState
  catalog: readonly CapabilityRead[]
  templates: readonly TemplateMeta[]
  saving: boolean
  onChange: (changes: PermissionChange[]) => void
}

/**
 * Everything a person can do, under the service it belongs to. The parent owns
 * the data: an existing account saves each change, a new one keeps a draft.
 */
export function ServicePermissionsEditor({ access, catalog, templates, saving, onChange }: EditorProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(['generalBook']))
  const byId = useMemo(() => new Map(catalog.map((entry) => [entry.id, entry])), [catalog])
  const templateById = useMemo(() => new Map(templates.map((item) => [item.id, item])), [templates])
  const groups = useMemo(() => buildPermissionGroups(catalog, access), [catalog, access])
  const arabic = i18n.language.startsWith('ar')

  const textOf = (id: string) => localizeCapability(byId.get(id), id, i18n.language)
  const serviceName = (id: string): string => {
    if (id === 'other') return t('access.permissions.serviceOther')
    const template = templateById.get(id)
    return (arabic ? template?.name_ar : template?.name_en) || textOf(serviceCap(id)).label
  }

  const needle = searchKey(query)
  const matches = (...values: string[]): boolean => values.some((value) => searchKey(value).includes(needle))
  const matchesAny = (ids: string[], ...names: string[]): boolean =>
    matches(...names) || ids.some((id) => matches(id, textOf(id).label, textOf(id).description))
  /** The group with only what the search finds; the whole group when its own name matches. */
  const narrow = (group: PermissionGroup): PermissionGroup | null => {
    if (!needle || matches(t(`access.permissions.groups.${group.id}`))) return group
    const found: PermissionGroup = {
      ...group,
      actions: group.actions.filter((id) => matchesAny([id])),
      services: group.services.filter((id) => matchesAny([serviceCap(id), serviceRecordsCap(id)], id, serviceName(id))),
      recordCategories: group.recordCategories.filter((code) => matchesAny([recordCategoryCap(code)], code)),
      writeCategories: group.writeCategories.filter((code) =>
        matchesAny([writeCategoryCap(code)], code, textOf(recordCategoryCap(code)).label)),
      fridayDuty: group.fridayDuty && matchesAny([FRIDAY_DUTY_VIEW_CAP, FRIDAY_DUTY_MANAGE_CAP], t('fridayDuty.title')),
    }
    const mainFound = group.main !== null && matchesAny([group.main])
    const inner = groupCapabilities({ ...found, main: null }).length
    return mainFound || inner > 0 ? found : null
  }
  const shown = groups.map(narrow).filter((group) => group !== null)

  const toggleOpen = (id: string): void =>
    setOpen((previous) => {
      const next = new Set(previous)
      if (!next.delete(id)) next.add(id)
      return next
    })

  return (
    <section aria-label={t('access.permissions.editorLabel')} className="flex flex-col gap-3">
      <div className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-surface px-3 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15">
        <Search className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.8} aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            // This editor sits inside the create-account form: searching must not submit it.
            if (event.key === 'Enter') event.preventDefault()
          }}
          placeholder={t('access.permissions.searchPlaceholder')}
          aria-label={t('access.permissions.searchPlaceholder')}
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
      </div>
      {shown.length === 0 ? (
        <EmptyState
          message={t('access.permissions.noResults')}
          description={t('access.permissions.noResultsHint')}
          actionLabel={t('access.permissions.clearSearch')}
          onAction={() => setQuery('')}
        />
      ) : (
        <div className="divide-y divide-hairline rounded-xl border border-hairline bg-surface">
          {shown.map((group) => (
            <GroupSection
              key={group.id}
              group={group}
              whole={groups.find((item) => item.id === group.id) ?? group}
              expanded={needle !== '' || open.has(group.id)}
              access={access}
              saving={saving}
              textOf={textOf}
              serviceName={serviceName}
              onToggle={() => toggleOpen(group.id)}
              onChange={onChange}
            />
          ))}
        </div>
      )}
    </section>
  )
}

function GroupSection({
  group,
  whole,
  expanded,
  access,
  saving,
  textOf,
  serviceName,
  onToggle,
  onChange,
}: {
  group: PermissionGroup
  /** Unfiltered, so counts and the header switch never depend on the search. */
  whole: PermissionGroup
  expanded: boolean
  access: AccessState
  saving: boolean
  textOf: (id: string) => { label: string; description: string }
  serviceName: (id: string) => string
  onToggle: () => void
  onChange: (changes: PermissionChange[]) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const baseId = useId()
  const { effective, roleDefaults } = access
  const has = (id: string): boolean => effective.has(id)
  const changed = (id: string): boolean => effective.has(id) !== roleDefaults.has(id)
  const set = (id: string, granted: boolean): PermissionChange => permissionChange(id, granted, roleDefaults)

  const all = groupCapabilities(whole)
  /** What the summary counts: a service is one item, on while its papers open. */
  const items = [
    ...(whole.main ? [has(whole.main)] : []),
    ...whole.actions.map(has),
    ...whole.services.map((id) => has(serviceRecordsCap(id))),
    ...(whole.fridayDuty ? [has(FRIDAY_DUTY_VIEW_CAP) || has(FRIDAY_DUTY_MANAGE_CAP)] : []),
    ...whole.recordCategories.map((code) => has(recordCategoryCap(code))),
    ...whole.writeCategories.map((code) => has(writeCategoryCap(code)) && has(recordCategoryCap(code))),
  ]
  const changedIds = all.filter(changed)
  const on = whole.main === null || has(whole.main)
  const Icon = GROUP_ICONS[group.id] ?? HardHat
  const title = t(`access.permissions.groups.${group.id}`)
  const hasBody = all.length > (whole.main === null ? 0 : 1)
  // Its actions are off with it, so there is nothing to choose until it is on.
  const closedOff = whole.exclusive && !on
  const summary = whole.main !== null && !on
    ? t('access.permissions.off')
    : hasBody
      ? t('access.permissions.onCount', { on: items.filter(Boolean).length, total: items.length })
      : t('access.permissions.on')
  const mainText = whole.main === null ? null : textOf(whole.main).description
  const bodyId = `${baseId}-body`
  const legendId = `${baseId}-legend`

  const serviceState = (id: string): ServiceState =>
    !has(serviceRecordsCap(id)) ? 'hidden' : has(serviceCap(id)) ? 'full' : 'records'
  const fridayState: FridayState = has(FRIDAY_DUTY_MANAGE_CAP) ? 'manage' : has(FRIDAY_DUTY_VIEW_CAP) ? 'view' : 'hidden'
  const writesPapers = (group.id === 'generalBook' || group.id === 'services') && whole.services.some((id) => serviceState(id) === 'full')
  const missing = !writesPapers
    ? null
    : !has(GENERATE_CAP) && group.id !== 'services'
      ? 'needsGenerate'
      : has(GENERATE_CAP) && !canOpenPapers(has)
        ? 'needsPlace'
        : null

  const header = (
    <>
      <span
        className={cn(
          'grid h-9 w-9 shrink-0 place-items-center rounded-lg',
          on ? 'bg-primary-soft text-primary' : 'bg-surface-tinted text-muted-foreground',
        )}
      >
        <Icon className="h-[1.1rem] w-[1.1rem]" strokeWidth={1.8} aria-hidden />
      </span>
      <span className="min-w-0 flex-1 text-start">
        <span className="block text-[0.95em] font-semibold text-foreground">{title}</span>
        <span className="block text-xs text-muted-foreground">
          {summary}
          {changedIds.length > 0 ? (
            <span className="text-warning"> · {t('access.permissions.changedCount', { count: changedIds.length })}</span>
          ) : null}
        </span>
      </span>
    </>
  )

  return (
    <section aria-label={title}>
      <div className="flex items-center gap-1 pe-3">
        {hasBody ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={onToggle}
            className={cn('flex min-h-14 min-w-0 flex-1 items-center gap-3 rounded-lg px-4 py-2 hover:bg-surface-tinted/60', FOCUS)}
          >
            {header}
            <ChevronDown
              className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none', expanded && 'rotate-180')}
              strokeWidth={1.8}
              aria-hidden
            />
          </button>
        ) : (
          <div className="flex min-h-14 min-w-0 flex-1 items-center gap-3 px-4 py-2">{header}</div>
        )}
        {whole.main !== null ? (
          <PermissionSwitch
            checked={on}
            label={textOf(whole.main).label}
            describedBy={mainText ? `${baseId}-main` : undefined}
            blocked={saving}
            onChange={(next) => onChange(mainSwitchChanges(whole, next, roleDefaults))}
          />
        ) : null}
      </div>
      {mainText ? (
        <p id={`${baseId}-main`} hidden={hasBody && !expanded} className="-mt-1 pb-3 pe-4 ps-16 text-xs leading-relaxed text-muted-foreground">
          <bdi dir="auto">{mainText}</bdi>
        </p>
      ) : null}
      {hasBody && expanded ? (
        <div id={bodyId} className="flex flex-col gap-4 pb-4 pe-4 ps-4 sm:ps-16">
          {missing ? (
            <p role="note" className="flex items-start gap-2 rounded-lg bg-warning-soft px-3 py-2 text-xs leading-relaxed text-foreground">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-warning" strokeWidth={1.8} aria-hidden />
              {t(`access.permissions.${missing}`)}
            </p>
          ) : null}
          {group.services.length > 0 || group.fridayDuty ? (
            <div>
              <div className="divide-y divide-hairline">
                {group.services.map((id) => {
                  const artwork = artworkForTemplate(id)
                  return (
                    <ChoiceRow<ServiceState>
                      key={id}
                      label={serviceName(id)}
                      hint={id === 'other' ? t('access.permissions.serviceOtherHint') : undefined}
                      artwork={artwork ? <ServiceArtwork artwork={artwork} size="row" /> : undefined}
                      choices={(['full', 'records', 'hidden'] as const).map((value) => ({
                        value,
                        label: t(`access.permissions.service.${value}`),
                      }))}
                      value={serviceState(id)}
                      blocked={saving}
                      describedBy={legendId}
                      changed={changed(serviceCap(id)) || changed(serviceRecordsCap(id))}
                      onSelect={(next) =>
                        onChange([set(serviceCap(id), next === 'full'), set(serviceRecordsCap(id), next !== 'hidden')])
                      }
                    />
                  )
                })}
                {group.fridayDuty ? (
                  <ChoiceRow<FridayState>
                    label={t('fridayDuty.title')}
                    artwork={<ServiceArtwork artwork="friday-duty" size="row" />}
                    choices={(['manage', 'view', 'hidden'] as const).map((value) => ({
                      value,
                      label: t(`access.permissions.friday.${value}`),
                    }))}
                    value={fridayState}
                    blocked={saving}
                    describedBy={legendId}
                    changed={changed(FRIDAY_DUTY_VIEW_CAP) || changed(FRIDAY_DUTY_MANAGE_CAP)}
                    onSelect={(next) =>
                      onChange([set(FRIDAY_DUTY_VIEW_CAP, next === 'view'), set(FRIDAY_DUTY_MANAGE_CAP, next === 'manage')])
                    }
                  />
                ) : null}
              </div>
              <p id={legendId} className="mt-2 text-xs leading-relaxed text-muted-foreground">
                {t(group.services.length > 0 ? 'access.permissions.service.legend' : 'access.permissions.friday.legend')}
              </p>
            </div>
          ) : null}

          {group.writeCategories.length > 0 ? (
            <CategoryChoices
              title={t('access.permissions.writeCategories')}
              hint={t('access.permissions.writeCategoriesHint')}
              codes={group.writeCategories}
              capOf={writeCategoryCap}
              labelOf={(code) => textOf(recordCategoryCap(code)).label}
              has={has}
              blockedBy={(code) =>
                has(recordCategoryCap(code)) ? null : t('access.permissions.categoryHiddenInRecords')
              }
              saving={saving}
              set={set}
              onChange={onChange}
            />
          ) : null}
          {group.recordCategories.length > 0 ? (
            <CategoryChoices
              title={t('access.permissions.recordCategories')}
              hint={t('access.permissions.recordCategoriesHint')}
              codes={group.recordCategories}
              capOf={recordCategoryCap}
              labelOf={(code) => textOf(recordCategoryCap(code)).label}
              has={has}
              blockedBy={() => null}
              saving={saving}
              set={set}
              onChange={onChange}
            />
          ) : null}

          {closedOff ? (
            <p className="text-xs text-muted-foreground">{t('access.permissions.turnOnFirst', { name: title })}</p>
          ) : group.actions.length > 0 ? (
            <ul className="divide-y divide-hairline">
              {group.actions.map((id) => {
                const { label, description } = textOf(id)
                const descriptionId = `${baseId}-${id}`
                return (
                  <li key={id} className="flex items-center gap-3 py-1.5">
                    <span className="min-w-0 flex-1">
                      <bdi dir="auto" className="block text-sm font-medium text-foreground">{label}</bdi>
                      <bdi id={descriptionId} dir="auto" className="block text-xs leading-relaxed text-muted-foreground">
                        {description}
                      </bdi>
                      {changed(id) ? <ChangedMark /> : null}
                    </span>
                    <PermissionSwitch
                      checked={has(id)}
                      label={label}
                      describedBy={descriptionId}
                      blocked={saving}
                      onChange={(next) => onChange([set(id, next)])}
                    />
                  </li>
                )
              })}
            </ul>
          ) : null}
          {changedIds.length > 0 ? (
            <button
              type="button"
              aria-disabled={saving}
              onClick={() => {
                if (!saving) onChange(changedIds.map((capability) => ({ capability, effect: null })))
              }}
              className={cn('min-h-11 self-start rounded-md text-xs font-medium text-primary-text underline-offset-4 hover:underline', FOCUS)}
            >
              {t('access.permissions.resetGroup')}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

function CategoryChoices({
  title,
  hint,
  codes,
  capOf,
  labelOf,
  has,
  blockedBy,
  saving,
  set,
  onChange,
}: {
  title: string
  hint: string
  codes: string[]
  capOf: (code: string) => string
  labelOf: (code: string) => string
  has: (id: string) => boolean
  /** Why this category cannot be on, whatever this switch says. */
  blockedBy: (code: string) => string | null
  saving: boolean
  set: (id: string, granted: boolean) => PermissionChange
  onChange: (changes: PermissionChange[]) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const titleId = useId()
  const free = codes.filter((code) => blockedBy(code) === null)
  const bulk = (granted: boolean): void => {
    // "None" also clears a category hidden in Records, or showing it again would make it writable.
    const changes = (granted ? free : codes).filter((code) => has(capOf(code)) !== granted).map((code) => set(capOf(code), granted))
    if (!saving && changes.length > 0) onChange(changes)
  }
  return (
    <div role="group" aria-labelledby={titleId}>
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h4 id={titleId} className="text-sm font-medium text-foreground">{title}</h4>
        <span className="flex gap-1">
          {([true, false] as const).map((granted) => (
            <button
              key={String(granted)}
              type="button"
              aria-disabled={saving}
              onClick={() => bulk(granted)}
              className={cn('min-h-9 rounded-md px-2 text-xs font-medium text-primary-text hover:bg-surface-tinted max-sm:min-h-11', FOCUS)}
            >
              {t(granted ? 'access.permissions.selectAll' : 'access.permissions.selectNone')}
            </button>
          ))}
        </span>
      </div>
      <p className="mb-2 text-xs leading-relaxed text-muted-foreground">{hint}</p>
      <div className="grid gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
        {codes.map((code) => {
          const reason = blockedBy(code)
          const checked = reason === null && has(capOf(code))
          return (
            <button
              key={code}
              type="button"
              role="checkbox"
              aria-checked={checked}
              aria-disabled={saving || reason !== null}
              onClick={() => {
                if (!saving && reason === null) onChange([set(capOf(code), !checked)])
              }}
              className={cn(
                'flex min-h-11 items-center gap-2 rounded-lg border px-3 py-1.5 text-start text-[0.82em] transition-colors motion-reduce:transition-none',
                FOCUS,
                checked ? 'border-primary/50 bg-primary-soft text-foreground' : 'border-hairline bg-surface text-muted-foreground',
                (saving || reason !== null) && 'cursor-not-allowed',
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'grid h-4 w-4 shrink-0 place-items-center rounded border',
                  checked ? 'border-primary bg-primary text-primary-foreground' : 'border-border-strong',
                )}
              >
                {checked ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
              </span>
              <span className="min-w-0">
                <span className="block [overflow-wrap:anywhere]">
                  <bdi dir="ltr" className="me-1.5 font-mono text-xs tabular-nums text-muted-foreground">{code}</bdi>{' '}
                  <bdi dir="auto">{labelOf(code)}</bdi>
                </span>
                {reason ? <span className="block text-xs">{reason}</span> : null}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
