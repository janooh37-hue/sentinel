import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import * as RadixDialog from '@radix-ui/react-dialog'
import {
  Archive,
  ArrowDownWideNarrow,
  ArrowRight,
  Ban,
  Check,
  Clock,
  CornerDownRight,
  Ellipsis,
  FileText,
  Filter,
  Info,
  Plus,
  Search,
  X,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { unitLabel } from '@/lib/dutyUnits'
import { Link } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { FilterSheet } from '@/components/ui/filter-sheet'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { Skeleton } from '@/components/ui/skeleton'
import { bidi, ltr } from '@/lib/bidi'
import {
  canIssueDutyCoverLetter,
  canOpenDutyCoverLetter,
  DUTY_COVER_MANAGE_CAP,
  DUTY_COVER_RECEIVE_CAP,
  type DutyCover,
  type DutyCoverLetter,
} from '@/lib/dutyCover'
import { pickEmployeeName } from '@/lib/employeeName'
import { parseUtcMs } from '@/lib/time'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIsMobile } from '@/lib/useIsMobile'
import { cn } from '@/lib/utils'
import { DutyCoverDetailSheet } from './DutyCoverDetailSheet'
import {
  DutyCoverConfirmDialog,
  DutyCoverExtendDialog,
  type DutyCoverAction,
} from './DutyCoverLifecycleDialog'
import { dubaiDayNumber } from './dutyCoverDates'
import {
  allowedCoverActions,
  availableLetterRefs,
  COVER_DIRECTIONS,
  COVER_TABS,
  coverPeriodBounds,
  coverStatusOf,
  coverTabOf,
  ENDED_WINDOW_DAYS,
  formatCoverPeriodText,
  formatCoverRelativeText,
  formatCoverTypeLabel,
  isCoverVisible,
  manageDateFormatters,
  pickCoverCrewName,
  selectCovers,
  splitOpenCovers,
  type CoverDirection,
  type CoverMenuAction,
  type CoverTab,
  type ManageDateFormatters,
} from './dutyCoverList'
import { useDutyCovers } from './dutyCoverQueries'
import { DutyCoverStatusMark } from './DutyCoverStatusMark'

interface DutyCoverManagementProps {
  tab: CoverTab
  onTabChange: (tab: CoverTab) => void
  selectedCoverId: number | null
  onOpenCover: (id: number) => void
  onCloseCover: () => void
  onClearUnavailableCover: () => void
  onAssign: () => void
  highlightedIds: ReadonlySet<number>
  onLetterIssued: (letter: DutyCoverLetter) => void
}

const SORT_KEY: Record<CoverTab, string> = {
  current: 'dutyLocations.cover.manage.sortCurrent',
  upcoming: 'dutyLocations.cover.manage.sortUpcoming',
  ended: 'dutyLocations.cover.manage.sortEnded',
}

const EMPTY_KEY: Record<CoverTab, string> = {
  current: 'dutyLocations.cover.manage.emptyCurrent',
  upcoming: 'dutyLocations.cover.manage.emptyUpcoming',
  ended: 'dutyLocations.cover.manage.emptyEnded',
}

const TOK_A = '__TDC_A__'
const TOK_B = '__TDC_B__'
const TOK_C = '__TDC_C__'

function desktopGridClass(canOpenLetter: boolean, canManage: boolean): string {
  if (canOpenLetter && canManage) {
    return 'lg:grid-cols-[minmax(0,1.18fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(9.5rem,1.1fr)_minmax(0,0.94fr)_minmax(6.5rem,0.78fr)_6.75rem_3.25rem]'
  }
  if (canOpenLetter) {
    return 'lg:grid-cols-[minmax(0,1.18fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(9.5rem,1.1fr)_minmax(0,0.94fr)_minmax(6.5rem,0.78fr)_6.75rem]'
  }
  if (canManage) {
    return 'lg:grid-cols-[minmax(0,1.18fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(9.5rem,1.1fr)_minmax(0,0.94fr)_minmax(6.5rem,0.78fr)_3.25rem]'
  }
  return 'lg:grid-cols-[minmax(0,1.18fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(9.5rem,1.1fr)_minmax(0,0.94fr)_minmax(6.5rem,0.78fr)]'
}

function ActionGlyph({ action }: { action: CoverMenuAction }): React.JSX.Element {
  const cls = 'size-4 shrink-0'
  switch (action) {
    case 'extend':
      return <Clock className={cls} strokeWidth={1.8} aria-hidden />
    case 'openLetter':
      return <FileText className={cls} strokeWidth={1.8} aria-hidden />
    case 'showLetter':
      return <Filter className={cls} strokeWidth={1.8} aria-hidden />
    case 'issue':
      return <Plus className={cls} strokeWidth={1.8} aria-hidden />
    case 'return':
      return <CornerDownRight className={cn(cls, 'rtl:-scale-x-100')} strokeWidth={1.8} aria-hidden />
    case 'cancel':
      return <Ban className={cls} strokeWidth={1.8} aria-hidden />
  }
}

function actionLabelKey(action: CoverMenuAction): string {
  switch (action) {
    case 'extend':
      return 'dutyLocations.cover.extend'
    case 'openLetter':
      return 'dutyLocations.cover.openLetter'
    case 'showLetter':
      return 'dutyLocations.cover.manage.showLetter'
    case 'issue':
      return 'dutyLocations.cover.letter'
    case 'return':
      return 'dutyLocations.cover.return'
    case 'cancel':
      return 'dutyLocations.cover.cancel'
  }
}

function dialogKindToMenuAction(kind: DutyCoverAction): CoverMenuAction {
  return kind === 'letter' ? 'issue' : kind
}

function ShortDateTimeNode({ instantMs, formatters }: {
  instantMs: number
  formatters: ManageDateFormatters
}): React.JSX.Element {
  const { t } = useTranslation()
  const dateText = formatters.short.format(instantMs)
  const timeText = formatters.time.format(instantMs)
  const pattern = t('dutyLocations.cover.manage.at', { date: TOK_A, time: TOK_B })
  const parts = pattern.split(new RegExp(`(${TOK_A}|${TOK_B})`))
  return (
    <span className="whitespace-nowrap">
      {parts.map((part, idx) => {
        if (part === TOK_A) return <span key={idx}>{dateText}</span>
        if (part === TOK_B) return <bdi key={idx} dir="ltr" className="font-mono">{timeText}</bdi>
        return <span key={idx}>{part}</span>
      })}
    </span>
  )
}

function RangeChunks({ fromNode, toNode }: {
  fromNode: React.ReactNode
  toNode: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const pattern = t('dutyLocations.cover.manage.range', { from: TOK_A, to: TOK_B })
  const [prefix = '', rest = ''] = pattern.split(TOK_A)
  const [mid = '', suffix = ''] = rest.split(TOK_B)
  const midTrimmed = mid.trim()
  const glueMidToEnd = midTrimmed.length > 0 && midTrimmed !== '–' && midTrimmed !== '-'
  return (
    <>
      <span className="whitespace-nowrap">
        {prefix}
        {fromNode}
        {!glueMidToEnd && midTrimmed ? ` ${midTrimmed}` : ''}
      </span>
      {' '}
      <span className="whitespace-nowrap">
        {glueMidToEnd ? `${midTrimmed} ` : ''}
        {toNode}
        {suffix}
      </span>
    </>
  )
}

function CoverPeriodDisplay({ cover, formatters }: {
  cover: DutyCover
  formatters: ManageDateFormatters
}): React.JSX.Element {
  const { t } = useTranslation()
  const { startsMs, endsMs, wholeDays, returned } = coverPeriodBounds(cover)
  const sameDay = dubaiDayNumber(startsMs) === dubaiDayNumber(endsMs)
  if (wholeDays) {
    if (returned) {
      const returnNode = <ShortDateTimeNode instantMs={endsMs} formatters={formatters} />
      if (sameDay) return returnNode
      return (
        <RangeChunks
          fromNode={formatters.short.format(startsMs)}
          toNode={returnNode}
        />
      )
    }
    if (sameDay) {
      return <span className="whitespace-nowrap">{formatters.short.format(startsMs)}</span>
    }
    return (
      <RangeChunks
        fromNode={formatters.short.format(startsMs)}
        toNode={formatters.short.format(endsMs)}
      />
    )
  }
  if (sameDay) {
    const dateText = formatters.short.format(startsMs)
    const fromTime = formatters.time.format(startsMs)
    const toTime = formatters.time.format(endsMs)
    if (formatters.isAr) {
      const pattern = t('dutyLocations.cover.manage.sameDayHours', { date: TOK_A, from: TOK_B, to: TOK_C })
      const [beforeDate = '', afterDate = ''] = pattern.split(TOK_A)
      const [betweenDateAndFrom = '', afterFrom = ''] = afterDate.split(TOK_B)
      const [betweenFromAndTo = '', afterTo = ''] = afterFrom.split(TOK_C)
      const sepMatch = /^([،,])\s*(.*)$/.exec(betweenDateAndFrom)
      const datePunct = sepMatch ? sepMatch[1] : ''
      const fromLead = sepMatch ? sepMatch[2] : betweenDateAndFrom.trim()
      return (
        <>
          <span className="whitespace-nowrap">
            {beforeDate}
            {dateText}
            {datePunct}
          </span>
          {' '}
          <span className="whitespace-nowrap">
            {fromLead ? `${fromLead} ` : ''}
            <bdi dir="ltr" className="font-mono">{fromTime}</bdi>
          </span>
          {' '}
          <span className="whitespace-nowrap">
            {betweenFromAndTo.trim() ? `${betweenFromAndTo.trim()} ` : ''}
            <bdi dir="ltr" className="font-mono">{toTime}</bdi>
            {afterTo}
          </span>
        </>
      )
    }
    return (
      <>
        <span className="whitespace-nowrap">{dateText},</span>
        {' '}
        <span className="whitespace-nowrap">
          <bdi dir="ltr" className="font-mono">{fromTime}</bdi>
          {'–'}
          <bdi dir="ltr" className="font-mono">{toTime}</bdi>
        </span>
      </>
    )
  }
  return (
    <RangeChunks
      fromNode={<ShortDateTimeNode instantMs={startsMs} formatters={formatters} />}
      toNode={<ShortDateTimeNode instantMs={endsMs} formatters={formatters} />}
    />
  )
}

function CoverRelativeDisplay({ cover, now, formatters }: {
  cover: DutyCover
  now: number
  formatters: ManageDateFormatters
}): React.JSX.Element {
  const { t } = useTranslation()
  const tab = coverTabOf(cover, now)
  if (tab === 'ended') {
    const endedMs = parseUtcMs(cover.ended_at ?? cover.ends_at)
    const key = cover.outcome === 'cancelled'
      ? 'dutyLocations.cover.manage.cancelledOn'
      : 'dutyLocations.cover.manage.endedOn'
    const parts = t(key, { date: TOK_A }).split(TOK_A)
    return (
      <>
        {parts[0]}
        <span className="whitespace-nowrap">{formatters.short.format(endedMs)}</span>
        {parts[1]}
      </>
    )
  }
  if (tab === 'current') {
    const endsMs = parseUtcMs(cover.ends_at)
    const days = Math.max(0, dubaiDayNumber(endsMs) - dubaiDayNumber(now))
    if (days === 0) {
      const parts = t('dutyLocations.cover.manage.leftDays', { count: 0, time: TOK_A }).split(TOK_A)
      return (
        <>
          {parts[0]}
          <bdi dir="ltr" className="whitespace-nowrap font-mono">{formatters.time.format(endsMs)}</bdi>
          {parts[1]}
        </>
      )
    }
  }
  return <>{formatCoverRelativeText(cover, now, formatters, t)}</>
}

export function DutyCoverManagement({
  tab,
  onTabChange,
  selectedCoverId,
  onOpenCover,
  onCloseCover,
  onClearUnavailableCover,
  onAssign,
  highlightedIds,
  onLetterIssued,
}: DutyCoverManagementProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const isMobile = useIsMobile()
  const id = useId()

  const canManage = has(DUTY_COVER_MANAGE_CAP)
  const canViewIncoming = has(DUTY_COVER_RECEIVE_CAP)
  const canOpenLetter = canOpenDutyCoverLetter(has)
  const canIssueLetter = canIssueDutyCoverLetter(has)

  const [search, setSearch] = useState('')
  const [direction, setDirection] = useState<CoverDirection>('all')
  const [letter, setLetter] = useState('')
  const [filterSheetOpen, setFilterSheetOpen] = useState(false)
  const [endedOpened, setEndedOpened] = useState(tab === 'ended')
  const [phoneMenuCoverId, setPhoneMenuCoverId] = useState<number | null>(null)
  const [activeDialog, setActiveDialog] = useState<{ coverId: number; kind: DutyCoverAction } | null>(null)
  const [retainedCover, setRetainedCover] = useState<DutyCover | null>(null)

  if (tab === 'ended' && !endedOpened) {
    setEndedOpened(true)
  }

  const openList = useDutyCovers(true, undefined, 'open')
  const deepLinkNeedsEnded =
    selectedCoverId !== null &&
    !openList.query.isLoading &&
    !openList.rows.some((row) => row.id === selectedCoverId)
  const endedEnabled = endedOpened || tab === 'ended' || deepLinkNeedsEnded
  const endedList = useDutyCovers(endedEnabled, undefined, 'ended')

  const now = openList.now
  const formatters = useMemo(() => manageDateFormatters(i18n.language), [i18n.language])

  const searchInputRef = useRef<HTMLInputElement>(null)
  const letterChipRef = useRef<HTMLButtonElement>(null)
  const detailHeadingRef = useRef<HTMLHeadingElement>(null)
  const tabButtonRefs = useRef<Record<CoverTab, HTMLButtonElement | null>>({
    current: null,
    upcoming: null,
    ended: null,
  })
  const activeTabRef = useRef<HTMLElement | null>(null)
  const detailReturnRef = useRef<HTMLElement | null>(null)
  const dialogReturnRef = useRef<HTMLElement | null>(null)
  const phoneMenuTriggerRef = useRef<HTMLElement | null>(null)
  const phoneMenuClosingForTransitionRef = useRef(false)
  const pendingFocusLetterChipRef = useRef(false)

  useEffect(() => {
    activeTabRef.current = tabButtonRefs.current[tab]
  }, [tab])

  const effectiveDirection: CoverDirection = canViewIncoming ? direction : 'all'
  const effectiveLetter = canOpenLetter ? letter : ''

  const { current: openCurrent, upcoming: openUpcoming } = useMemo(
    () => splitOpenCovers(openList.rows, now),
    [openList.rows, now],
  )

  const currentRows = useMemo(
    () =>
      selectCovers(openCurrent, {
        tab: 'current',
        canViewIncoming,
        canOpenLetter,
        direction: effectiveDirection,
        search,
        letter: effectiveLetter,
      }),
    [openCurrent, canViewIncoming, canOpenLetter, effectiveDirection, search, effectiveLetter],
  )

  const upcomingRows = useMemo(
    () =>
      selectCovers(openUpcoming, {
        tab: 'upcoming',
        canViewIncoming,
        canOpenLetter,
        direction: effectiveDirection,
        search,
        letter: effectiveLetter,
      }),
    [openUpcoming, canViewIncoming, canOpenLetter, effectiveDirection, search, effectiveLetter],
  )

  const endedRows = useMemo(
    () =>
      selectCovers(endedList.rows, {
        tab: 'ended',
        canViewIncoming,
        canOpenLetter,
        direction: effectiveDirection,
        search,
        letter: effectiveLetter,
      }),
    [endedList.rows, canViewIncoming, canOpenLetter, effectiveDirection, search, effectiveLetter],
  )

  const activeRows = tab === 'current' ? currentRows : tab === 'upcoming' ? upcomingRows : endedRows
  const activeTabSourceRows = tab === 'current' ? openCurrent : tab === 'upcoming' ? openUpcoming : endedList.rows
  const activeQuery = tab === 'ended' ? endedList.query : openList.query

  const letterOptions = useMemo(
    () =>
      canOpenLetter
        ? availableLetterRefs(activeTabSourceRows, { canViewIncoming, direction: effectiveDirection })
        : [],
    [canOpenLetter, activeTabSourceRows, canViewIncoming, effectiveDirection],
  )

  const allCovers = useMemo(() => [...openList.rows, ...endedList.rows], [openList.rows, endedList.rows])
  const liveSelectedCover = useMemo(
    () =>
      selectedCoverId !== null
        ? allCovers.find((row) => row.id === selectedCoverId && isCoverVisible(row, canViewIncoming)) ?? null
        : null,
    [allCovers, selectedCoverId, canViewIncoming],
  )

  const isTransitionRefetching = !openList.unavailable && !endedList.unavailable && (
    openList.query.isFetching || (endedEnabled && (endedList.query.isLoading || endedList.query.isFetching))
  )

  // Retain the open detail sheet while a cover transitions from open to ended during refetch.
  if (selectedCoverId === null && retainedCover !== null) {
    setRetainedCover(null)
  } else if (liveSelectedCover && liveSelectedCover !== retainedCover) {
    setRetainedCover(liveSelectedCover)
  } else if (selectedCoverId !== null && !liveSelectedCover && !isTransitionRefetching && retainedCover !== null) {
    setRetainedCover(null)
  }

  const selectedCover =
    liveSelectedCover ??
    (selectedCoverId !== null && retainedCover?.id === selectedCoverId && isTransitionRefetching
      ? retainedCover
      : null)

  // Clear an unresolvable ?cover deep link once both lists finish loading without transient errors.
  const openSettledOk = !openList.query.isLoading && !openList.query.isFetching && !openList.query.isError
  const endedSettledOk = endedEnabled && !endedList.query.isLoading && !endedList.query.isFetching && !endedList.query.isError
  useEffect(() => {
    if (selectedCoverId === null || liveSelectedCover !== null) return
    if (openSettledOk && endedSettledOk) {
      onClearUnavailableCover()
    }
  }, [endedSettledOk, liveSelectedCover, onClearUnavailableCover, openSettledOk, selectedCoverId])

  const actionCaps = useMemo(
    () => ({ canManage, canOpenLetter, canIssueLetter }),
    [canIssueLetter, canManage, canOpenLetter],
  )

  const phoneMenuCover = useMemo(() => {
    if (!canManage || phoneMenuCoverId === null) return null
    const row = activeRows.find((item) => item.id === phoneMenuCoverId)
    if (!row) return null
    return allowedCoverActions(row, now, actionCaps).length > 0 ? row : null
  }, [actionCaps, activeRows, canManage, now, phoneMenuCoverId])

  if (phoneMenuCoverId !== null && !phoneMenuCover) {
    setPhoneMenuCoverId(null)
  }

  const dialogCover = useMemo(() => {
    if (!activeDialog) return null
    const row = allCovers.find((item) => item.id === activeDialog.coverId)
    if (!row) return null
    const requiredAction = dialogKindToMenuAction(activeDialog.kind)
    return allowedCoverActions(row, now, actionCaps).includes(requiredAction) ? row : null
  }, [actionCaps, activeDialog, allCovers, now])

  if (activeDialog !== null && !dialogCover) {
    setActiveDialog(null)
  }
  const retryCover = openList.query.isError ? () => void openList.query.refetch() : undefined

  const activeFilterCount =
    Number(canViewIncoming && effectiveDirection !== 'all') + Number(canOpenLetter && Boolean(effectiveLetter))
  const hasFiltersOrSearch = Boolean(search.trim()) || activeFilterCount > 0
  const canFilter = canViewIncoming || canOpenLetter
  const countsKnown = !openList.query.isLoading && !openList.query.isError
  const gridClass = desktopGridClass(canOpenLetter, canManage)
  const panelId = `${id}-panel`

  function handleTabSelect(nextTab: CoverTab): void {
    if (nextTab === 'ended') setEndedOpened(true)
    onTabChange(nextTab)
  }

  function handleTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number): void {
    const isRtl = i18n.dir() === 'rtl' || document.documentElement.dir === 'rtl'
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + (isRtl ? -1 : 1) + COVER_TABS.length) % COVER_TABS.length
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex + (isRtl ? 1 : -1) + COVER_TABS.length) % COVER_TABS.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = COVER_TABS.length - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    const nextTab = COVER_TABS[nextIndex]!
    handleTabSelect(nextTab)
    tabButtonRefs.current[nextTab]?.focus()
  }

  function handleOpenDetail(cover: DutyCover, trigger: HTMLElement | null): void {
    detailReturnRef.current = trigger
    onOpenCover(cover.id)
  }

  function handleCloseDetail(): void {
    if (!detailReturnRef.current?.isConnected) {
      detailReturnRef.current = tabButtonRefs.current[tab]
    }
    onCloseCover()
  }

  const handleUnavailableDetail = useCallback(() => {
    setRetainedCover(null)
    if (!detailReturnRef.current?.isConnected) {
      detailReturnRef.current = tabButtonRefs.current[tab]
    }
    onClearUnavailableCover()
  }, [onClearUnavailableCover, tab])

  function handleTriggerAction(cover: DutyCover, kind: DutyCoverAction, trigger: HTMLElement | null): void {
    if (phoneMenuCoverId !== null) {
      phoneMenuClosingForTransitionRef.current = true
      setPhoneMenuCoverId(null)
    }
    dialogReturnRef.current =
      trigger ?? detailHeadingRef.current ?? detailReturnRef.current ?? tabButtonRefs.current[tab]
    setActiveDialog({ coverId: cover.id, kind })
  }

  function handleShowLetter(letterRef: string): void {
    if (phoneMenuCoverId !== null) {
      phoneMenuClosingForTransitionRef.current = true
      setPhoneMenuCoverId(null)
    }
    pendingFocusLetterChipRef.current = true
    setLetter(letterRef)
    detailReturnRef.current = null
    if (selectedCoverId !== null) onCloseCover()
  }

  useEffect(() => {
    if (!pendingFocusLetterChipRef.current) return
    if (selectedCover !== null || phoneMenuCover !== null || !effectiveLetter) return
    const timer = window.setTimeout(() => {
      if (!pendingFocusLetterChipRef.current) return
      pendingFocusLetterChipRef.current = false
      letterChipRef.current?.focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [effectiveLetter, phoneMenuCover, selectedCover])

  function handleClearAllFilters(): void {
    setSearch('')
    setDirection('all')
    setLetter('')
    searchInputRef.current?.focus()
  }

  function handleDialogClose(completedLifecycle?: boolean): void {
    const closingKind = activeDialog?.kind
    const closingCoverId = activeDialog?.coverId ?? null
    setActiveDialog(null)
    if (completedLifecycle && (closingKind === 'return' || closingKind === 'cancel')) {
      const liveRow = closingCoverId !== null
        ? document.querySelector<HTMLElement>(`[data-cover-row="${closingCoverId}"]`)
        : null
      const target = liveRow ?? (selectedCoverId !== null ? detailHeadingRef.current : null) ?? tabButtonRefs.current[tab]
      dialogReturnRef.current = target
      detailReturnRef.current = liveRow ?? tabButtonRefs.current[tab]
      if (selectedCoverId !== null) onCloseCover()
    }
  }

  function renderDirectionButtons(vertical: boolean): React.JSX.Element {
    return (
      <div
        role="group"
        aria-label={t('dutyLocations.cover.manage.direction')}
        className={cn(
          'rounded-lg border border-border bg-surface-raised p-0.5',
          vertical ? 'grid gap-1' : 'inline-flex items-center gap-0.5',
        )}
      >
        {COVER_DIRECTIONS.map((dir) => {
          const active = effectiveDirection === dir
          return (
            <button
              key={dir}
              type="button"
              aria-pressed={active}
              onClick={() => setDirection(dir)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md border text-start text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                vertical ? 'min-h-[44px] justify-between px-3 py-2 text-sm' : 'min-h-8 px-2.5 py-1',
                active
                  ? 'border-border-strong bg-surface font-semibold text-primary-text shadow-xs'
                  : 'border-transparent text-muted-foreground hover:bg-surface-tinted hover:text-foreground',
              )}
            >
              <span>{t(`dutyLocations.cover.manage.${dir}`)}</span>
              {active && <Check className="size-3.5 shrink-0" strokeWidth={2.2} aria-hidden />}
            </button>
          )
        })}
      </div>
    )
  }

  function renderLetterSelect(controlId: string, fullWidth: boolean): React.JSX.Element {
    const missingFromView = Boolean(effectiveLetter) && !letterOptions.includes(effectiveLetter)
    return (
      <div className={cn('min-w-0', fullWidth ? 'grid gap-1.5' : 'flex items-center gap-2')}>
        <label
          htmlFor={controlId}
          className={cn(
            fullWidth ? 'text-sm font-semibold text-primary-text' : 'text-xs font-medium text-muted-foreground',
          )}
        >
          {t('dutyLocations.cover.manage.letter')}
        </label>
        <select
          id={controlId}
          value={effectiveLetter}
          onChange={(event) => setLetter(event.target.value)}
          className={cn(
            NATIVE_SELECT,
            'max-w-full border-border-strong bg-surface text-foreground',
            fullWidth ? 'min-h-[44px] w-full text-sm' : 'h-8 py-1 text-xs',
          )}
        >
          <option value="">{t('dutyLocations.cover.manage.allLetters')}</option>
          {letterOptions.map((ref) => (
            <option key={ref} value={ref} dir="ltr">
              {formatters.isAr ? ltr(ref) : ref}
            </option>
          ))}
          {missingFromView && (
            <option value={effectiveLetter}>
              {t('dutyLocations.cover.manage.letterUnavailable', {
                ref: formatters.isAr ? ltr(effectiveLetter) : effectiveLetter,
              })}
            </option>
          )}
        </select>
      </div>
    )
  }

  function formatLocationLabel(
    department: string | null | undefined,
    unit: string | null | undefined,
    post: string | null | undefined,
  ): string {
    const unitName = unitLabel(unit?.trim(), t) || t('dutyLocations.unassigned')
    const deptLabel = department?.trim()
    const postLabel = post?.trim()
    const parts = [deptLabel, unitName, postLabel].filter(Boolean)
    return parts.join(' · ')
  }

  function rowDescription(cover: DutyCover): string {
    const status = coverStatusOf(cover, now)
    const statusLabel =
      status === 'active'
        ? t('dutyLocations.cover.active')
        : status === 'scheduled'
          ? t('dutyLocations.cover.scheduled')
          : t(`dutyLocations.cover.manage.${status}`)
    return t('dutyLocations.cover.manage.rowFacts', {
      stateLabel: t('dutyLocations.cover.manage.status'),
      status: statusLabel,
      homeLabel: t('dutyLocations.cover.manage.homeLocation'),
      home: formatLocationLabel(cover.home_department, cover.home_unit, cover.home_post),
      assignmentLabel: t('dutyLocations.cover.temporaryLocation'),
      assignment: formatLocationLabel(cover.to_department, cover.to_unit, cover.to_post),
      periodLabel: t('dutyLocations.cover.manage.period'),
      range: formatCoverPeriodText(cover, formatters, t),
      relative: formatCoverRelativeText(cover, now, formatters, t),
      typeLabel: t('dutyLocations.cover.mode'),
      type: formatCoverTypeLabel(cover, i18n.language, t),
    })
  }

  const activeLetterParts = effectiveLetter
    ? t('dutyLocations.cover.manage.activeLetter', { ref: TOK_A }).split(TOK_A)
    : null
  const searchedParts = search.trim()
    ? t('dutyLocations.cover.manage.searched', { query: TOK_A }).split(TOK_A)
    : null

  const columnHeader = (
    <div
      aria-hidden="true"
      className={cn(
        'sticky top-0 z-[3] hidden items-center gap-3.5 border-b border-border bg-surface-raised px-5 py-2.5 text-xs font-semibold text-muted-foreground lg:grid',
        gridClass,
      )}
    >
      <span>{t('dutyLocations.cover.manage.employee')}</span>
      <span>{t('dutyLocations.cover.manage.homeLocation')}</span>
      <span>{t('dutyLocations.cover.temporaryLocation')}</span>
      <span>{t('dutyLocations.cover.manage.period')}</span>
      <span>{t('dutyLocations.cover.mode')}</span>
      <span>{t('dutyLocations.cover.manage.status')}</span>
      {canOpenLetter && <span>{t('dutyLocations.cover.manage.letter')}</span>}
      {canManage && <span className="text-center">{t('dutyLocations.cover.manage.actionsColumn')}</span>}
    </div>
  )

  return (
    <section
      aria-label={t('dutyLocations.cover.title')}
      className="min-w-0 lg:rounded-xl lg:border lg:border-border lg:bg-surface"
    >
      {/* Toolbar */}
      <div className="space-y-2.5 rounded-xl border border-border bg-surface px-3 py-2.5 sm:px-4 lg:rounded-b-none lg:border-0 lg:border-b lg:border-hairline lg:px-5">
        {/* Scope line: tabs + search (+ mobile filters trigger) */}
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
          <div
            role="tablist"
            aria-label={t('dutyLocations.cover.title')}
            className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {COVER_TABS.map((tabKey, index) => {
              const selected = tab === tabKey
              const tabCount = tabKey === 'current' ? currentRows.length : tabKey === 'upcoming' ? upcomingRows.length : null
              return (
                <button
                  key={tabKey}
                  ref={(el) => {
                    tabButtonRefs.current[tabKey] = el
                  }}
                  id={`${id}-tab-${tabKey}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={panelId}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => handleTabSelect(tabKey)}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                  className={cn(
                    'relative inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-t-md px-2.5 py-1.5 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-[44px]',
                    selected
                      ? 'text-primary-text after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-primary'
                      : 'text-muted-foreground hover:bg-surface-raised hover:text-foreground',
                  )}
                >
                  <span>{t(`dutyLocations.cover.manage.${tabKey}`)}</span>
                  {tabCount !== null && countsKnown && (
                    <bdi
                      dir="ltr"
                      className={cn(
                        'font-mono text-xs font-medium tabular-nums',
                        selected ? 'text-primary-text' : 'text-muted-foreground',
                      )}
                    >
                      {formatters.number.format(tabCount)}
                    </bdi>
                  )}
                </button>
              )
            })}
          </div>

          <div className="flex min-w-0 items-center gap-2 sm:ms-auto sm:w-full sm:max-w-[19rem]">
            <div className="relative min-w-0 flex-1">
              <Search
                className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                strokeWidth={1.8}
                aria-hidden
              />
              <input
                ref={searchInputRef}
                id={`${id}-search`}
                type="search"
                autoComplete="off"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && search) {
                    event.preventDefault()
                    event.stopPropagation()
                    setSearch('')
                  }
                }}
                aria-label={t('dutyLocations.cover.employeeSearchHint')}
                placeholder={t('dutyLocations.cover.manage.searchPlaceholder')}
                className={cn(
                  'min-h-[44px] w-full min-w-0 rounded-lg border border-border-strong bg-surface py-1.5 ps-8 text-start text-sm text-foreground placeholder:text-[0.8125rem] placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9 sm:placeholder:text-sm',
                  search ? 'pe-9' : 'pe-2.5',
                )}
              />
              {search && (
                <button
                  type="button"
                  aria-label={t('dutyLocations.cover.manage.clearSearch')}
                  onClick={() => {
                    setSearch('')
                    searchInputRef.current?.focus()
                  }}
                  className="absolute end-1 top-1/2 inline-flex min-h-8 min-w-8 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                >
                  <X className="size-3.5" strokeWidth={2} aria-hidden />
                </button>
              )}
            </div>

            {canFilter && (
              <div className="sm:hidden">
                <FilterSheet
                  open={filterSheetOpen}
                  onOpenChange={setFilterSheetOpen}
                  title={t('dutyLocations.cover.manage.filters')}
                  triggerLabel={t('dutyLocations.cover.manage.filters')}
                  triggerAriaLabel={
                    activeFilterCount > 0
                      ? t('dutyLocations.cover.manage.filterCount', { count: activeFilterCount })
                      : undefined
                  }
                  triggerClassName="px-3"
                  activeCount={activeFilterCount}
                  footer={
                    <div className="flex items-center justify-between gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        className="min-h-[44px]"
                        onClick={() => {
                          setDirection('all')
                          setLetter('')
                        }}
                      >
                        {t('dutyLocations.cover.manage.clearFilters')}
                      </Button>
                      <Button
                        type="button"
                        className="min-h-[44px]"
                        onClick={() => setFilterSheetOpen(false)}
                      >
                        {t('dutyLocations.cover.manage.done')}
                      </Button>
                    </div>
                  }
                >
                  <div className="space-y-4">
                    {canViewIncoming && (
                      <section className="space-y-2">
                        <h3 className="text-sm font-semibold text-primary-text">
                          {t('dutyLocations.cover.manage.direction')}
                        </h3>
                        {renderDirectionButtons(true)}
                      </section>
                    )}
                    {canOpenLetter && renderLetterSelect(`${id}-letter-mobile`, true)}
                  </div>
                </FilterSheet>
              </div>
            )}
          </div>
        </div>

        {/* Filter line: desktop direction + desktop letter + removable letter chip + sort/window note */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {canViewIncoming && (
            <div className="hidden sm:block">{renderDirectionButtons(false)}</div>
          )}
          {canOpenLetter && (
            <div className="hidden sm:block">{renderLetterSelect(`${id}-letter-desktop`, false)}</div>
          )}
          {canOpenLetter && effectiveLetter && activeLetterParts && (
            <div className="flex min-w-0 flex-col items-start gap-1">
              <button
                ref={letterChipRef}
                type="button"
                aria-label={t('dutyLocations.cover.manage.removeLetter')}
                onClick={() => setLetter('')}
                className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-transparent bg-primary-soft px-2.5 py-1 text-xs font-medium text-primary-text transition-colors hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
              >
                <span>
                  {activeLetterParts[0]}
                  <bdi dir="ltr" className="font-mono tabular-nums">{effectiveLetter}</bdi>
                  {activeLetterParts[1]}
                </span>
                <X className="size-3.5 shrink-0" strokeWidth={2} aria-hidden />
              </button>
              <span className="break-words text-xs text-muted-foreground">
                {t('dutyLocations.cover.manage.letterScope', {
                  tab: t(`dutyLocations.cover.manage.${tab}`),
                })}
              </span>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground sm:ms-auto">
            {tab === 'ended' && (
              <span>
                {t('dutyLocations.cover.manage.lastDays', { count: ENDED_WINDOW_DAYS })}
              </span>
            )}
            <span className="inline-flex items-center gap-1.5">
              <ArrowDownWideNarrow className="size-3.5 shrink-0" strokeWidth={1.8} aria-hidden />
              {t('dutyLocations.cover.manage.sort', { order: t(SORT_KEY[tab]) })}
            </span>
          </div>
        </div>
      </div>

      {/* Tab panel */}
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${id}-tab-${tab}`}
        aria-busy={activeQuery.isLoading}
        className="min-w-0"
      >
        {activeQuery.isLoading ? (
          <>
            {columnHeader}
            <div
              role="status"
              aria-label={t('common.loading')}
              className="mt-2 space-y-2 lg:mt-0 lg:space-y-0 lg:divide-y lg:divide-hairline"
            >
              {Array.from({ length: 4 }, (_, index) => (
                <div
                  key={index}
                  aria-hidden="true"
                  className={cn(
                    'grid grid-cols-[minmax(0,1fr)_auto] gap-2 bg-surface p-3 max-lg:rounded-xl max-lg:border max-lg:border-border lg:items-center lg:gap-3.5 lg:px-5 lg:py-4',
                    gridClass,
                  )}
                >
                  <div className="space-y-1.5">
                    <Skeleton className="h-3.5 w-28" />
                    <Skeleton className="h-3 w-16" />
                  </div>
                  <div className="hidden space-y-1.5 lg:block">
                    <Skeleton className="h-3.5 w-24" />
                    <Skeleton className="h-3 w-14" />
                  </div>
                  <div className="hidden space-y-1.5 lg:block">
                    <Skeleton className="h-3.5 w-24" />
                    <Skeleton className="h-3 w-14" />
                  </div>
                  <div className="hidden space-y-1.5 lg:block">
                    <Skeleton className="h-3.5 w-28" />
                    <Skeleton className="h-3 w-20" />
                  </div>
                  <Skeleton className="hidden h-3.5 w-24 lg:block" />
                  <Skeleton className="h-5 w-20 rounded-md" />
                  {canOpenLetter && <Skeleton className="hidden h-3.5 w-20 lg:block" />}
                  {canManage && <Skeleton className="hidden h-6 w-6 justify-self-center lg:block" />}
                </div>
              ))}
            </div>
          </>
        ) : activeQuery.isError ? (
          <div className="mt-2 flex flex-col items-start gap-3 rounded-xl border border-border bg-surface p-6 lg:mt-0 lg:rounded-none lg:rounded-b-xl lg:border-0">
            <h2 role="alert" className="flex items-center gap-2 text-base font-semibold text-foreground">
              <Info className="size-4 shrink-0 text-destructive-text" aria-hidden />
              {t('dutyLocations.cover.loadError')}
            </h2>
            <Button type="button" variant="secondary" size="sm" onClick={() => void activeQuery.refetch()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : (
          <>
            {columnHeader}
            {activeRows.length === 0 ? (
              <div className="mt-2 flex min-h-40 flex-col items-start justify-center gap-3 rounded-xl border border-border bg-surface p-5 lg:mt-0 lg:rounded-none lg:rounded-b-xl lg:border-0 lg:px-5">
                <h2 className="flex items-center gap-2 text-base font-semibold text-primary-text">
                  {hasFiltersOrSearch ? (
                    <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  ) : (
                    <Archive className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  )}
                  {hasFiltersOrSearch
                    ? t('dutyLocations.cover.manage.filteredEmpty')
                    : t(EMPTY_KEY[tab], { count: ENDED_WINDOW_DAYS })}
                </h2>
                {hasFiltersOrSearch && searchedParts && (
                  <p className="max-w-full break-words text-sm text-muted-foreground">
                    {searchedParts[0]}
                    <bdi>{search.trim()}</bdi>
                    {searchedParts[1]}
                  </p>
                )}
                {hasFiltersOrSearch ? (
                  <Button type="button" variant="secondary" size="sm" onClick={handleClearAllFilters}>
                    {t(
                      search.trim()
                        ? 'dutyLocations.cover.manage.clearSearchFilters'
                        : 'dutyLocations.cover.manage.clearFilters',
                    )}
                  </Button>
                ) : (
                  tab !== 'ended' &&
                  canManage && (
                    <Button type="button" variant="secondary" size="sm" onClick={onAssign}>
                      <Plus className="size-4" strokeWidth={2} aria-hidden />
                      {t('dutyLocations.cover.manage.assign')}
                    </Button>
                  )
                )}
              </div>
            ) : (
              <ul
                role="list"
                className="mt-2 space-y-2 lg:mt-0 lg:space-y-0 lg:divide-y lg:divide-hairline"
              >
                {activeRows.map((cover) => {
                  const name = pickEmployeeName(cover, i18n.language)
                  const crewName = pickCoverCrewName(cover, i18n.language)
                  const status = coverStatusOf(cover, now)
                  const actions = allowedCoverActions(cover, now, actionCaps)
                  const selected = selectedCover?.id === cover.id
                  const newlyAssigned = highlightedIds.has(cover.id)
                  const hasLetterLink = canOpenLetter && cover.letter_book_id != null && Boolean(cover.letter_ref)
                  const summaryId = `${id}-row-summary-${cover.id}`

                  return (
                    <li
                      key={cover.id}
                      data-cover-id={cover.id}
                      data-selected={selected || undefined}
                      data-highlighted={newlyAssigned || undefined}
                      className={cn(
                        'relative grid min-w-0 items-center gap-x-2 gap-y-1 bg-surface p-3 transition-colors hover:bg-surface-tinted',
                        'max-lg:rounded-xl max-lg:border max-lg:border-border',
                        'lg:min-h-[4.375rem] lg:gap-3.5 lg:px-5 lg:py-3 lg:last:rounded-b-xl',
                        canManage ? 'grid-cols-[minmax(0,1fr)_auto_auto]' : 'grid-cols-[minmax(0,1fr)_auto]',
                        gridClass,
                        selected && 'bg-primary-soft',
                        newlyAssigned && 'cover-row-highlight',
                      )}
                    >
                      <button
                        type="button"
                        data-cover-row={cover.id}
                        aria-haspopup="dialog"
                        aria-describedby={summaryId}
                        onClick={(event) => handleOpenDetail(cover, event.currentTarget)}
                        className="absolute inset-0 z-[1] rounded-[inherit] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <span className="sr-only">
                          {t('dutyLocations.cover.manage.rowName', {
                            name: formatters.isAr ? bidi(name) : name,
                            id: formatters.isAr ? ltr(cover.employee_id) : cover.employee_id,
                          })}
                        </span>
                      </button>
                      <span id={summaryId} hidden>
                        {rowDescription(cover)}
                      </span>

                      {/* 1. Employee */}
                      <span
                        aria-hidden="true"
                        className="col-start-1 row-start-1 min-w-0 lg:col-auto lg:row-auto"
                      >
                        <span className="block break-words text-[0.9375rem] font-bold leading-snug text-primary-text lg:text-sm">
                          <bdi>{name}</bdi>
                        </span>
                        <span className="mt-0.5 hidden font-mono text-xs tabular-nums text-muted-foreground lg:block">
                          <bdi dir="ltr">{cover.employee_id}</bdi>
                        </span>
                      </span>

                      {/* 2. Home (desktop) */}
                      <span aria-hidden="true" className="hidden min-w-0 lg:block">
                        <span className="block break-words text-sm text-foreground">
                          <bdi>{unitLabel(cover.home_unit?.trim(), t) || t('dutyLocations.unassigned')}</bdi>
                        </span>
                        {cover.home_post?.trim() && (
                          <span className="mt-0.5 block break-words text-xs text-muted-foreground">
                            <bdi>{cover.home_post}</bdi>
                          </span>
                        )}
                      </span>

                      {/* 3. Assignment (desktop) */}
                      <span aria-hidden="true" className="hidden min-w-0 lg:block">
                        <span className="block break-words text-sm text-foreground">
                          <bdi>{unitLabel(cover.to_unit, t)}</bdi>
                        </span>
                        {cover.to_post?.trim() && (
                          <span className="mt-0.5 block break-words text-xs text-muted-foreground">
                            <bdi>{cover.to_post}</bdi>
                          </span>
                        )}
                      </span>

                      {/* 4. Period */}
                      <span
                        aria-hidden="true"
                        className={cn(
                          'col-start-1 row-start-4 min-w-0 pt-0.5 lg:col-auto lg:row-auto lg:pt-0',
                          !hasLetterLink && 'col-span-full lg:col-span-1',
                        )}
                      >
                        <span className="block break-words text-sm tabular-nums text-foreground">
                          <CoverPeriodDisplay cover={cover} formatters={formatters} />
                        </span>
                        <span className="mt-0.5 block break-words text-xs tabular-nums text-muted-foreground">
                          <CoverRelativeDisplay cover={cover} now={now} formatters={formatters} />
                        </span>
                      </span>

                      {/* 5. Cover type (desktop) */}
                      <span aria-hidden="true" className="hidden min-w-0 lg:block">
                        <span className="block break-words text-sm text-foreground">
                          {t(`dutyLocations.cover.${cover.mode}`)}
                        </span>
                        {crewName && (
                          <span className="mt-0.5 block break-words text-xs text-muted-foreground">
                            <bdi>{crewName}</bdi>
                          </span>
                        )}
                      </span>

                      {/* 6. State */}
                      <span
                        aria-hidden="true"
                        className="col-start-2 row-start-1 justify-self-end lg:col-auto lg:row-auto lg:justify-self-start"
                      >
                        <DutyCoverStatusMark status={status} />
                      </span>

                      {/* 7. Letter (only with canOpenDutyCoverLetter) */}
                      {canOpenLetter && (
                        <span className="relative z-[2] col-start-2 -col-end-1 row-start-4 justify-self-end self-end lg:col-auto lg:row-auto lg:justify-self-start lg:self-center">
                          {cover.letter_book_id != null && cover.letter_ref ? (
                            <Link
                              to={`/books/${cover.letter_book_id}`}
                              aria-label={t('dutyLocations.cover.manage.openLetterRef', {
                                ref: formatters.isAr ? ltr(cover.letter_ref) : cover.letter_ref,
                              })}
                              className="inline-flex min-h-9 items-center font-mono text-xs font-semibold tabular-nums text-primary-text underline underline-offset-4 hover:text-primary-hover focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
                            >
                              <bdi dir="ltr">{cover.letter_ref}</bdi>
                            </Link>
                          ) : (
                            <span
                              aria-hidden="true"
                              className="hidden text-xs text-muted-foreground lg:inline"
                            >
                              —
                            </span>
                          )}
                        </span>
                      )}

                      {/* 8. Actions (⋯ only with manage cap) */}
                      {canManage && (
                        <span className="relative z-[2] -my-1.5 -me-2 col-start-3 row-start-1 justify-self-end lg:m-0 lg:col-auto lg:row-auto lg:justify-self-center">
                          {actions.length > 0 &&
                            (isMobile ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="min-h-[44px] min-w-[44px] text-muted-foreground"
                                aria-label={t('dutyLocations.cover.actions', { name })}
                                aria-haspopup="dialog"
                                onClick={(event) => {
                                  phoneMenuTriggerRef.current = event.currentTarget
                                  dialogReturnRef.current = event.currentTarget
                                  setPhoneMenuCoverId(cover.id)
                                }}
                              >
                                <Ellipsis className="size-4" aria-hidden />
                              </Button>
                            ) : (
                              <DropdownMenu modal={false}>
                                <DropdownMenuTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    className="text-muted-foreground pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                                    aria-label={t('dutyLocations.cover.actions', { name })}
                                  >
                                    <Ellipsis className="size-4" aria-hidden />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent>
                                  {actions.map((menuAction) => {
                                    if (menuAction === 'openLetter' && cover.letter_book_id != null) {
                                      return (
                                        <DropdownMenuItem key={menuAction} asChild>
                                          <Link to={`/books/${cover.letter_book_id}`}>
                                            <ActionGlyph action="openLetter" />
                                            {t(actionLabelKey(menuAction))}
                                          </Link>
                                        </DropdownMenuItem>
                                      )
                                    }
                                    if (menuAction === 'showLetter' && cover.letter_ref) {
                                      return (
                                        <DropdownMenuItem
                                          key={menuAction}
                                          onSelect={() => handleShowLetter(cover.letter_ref!)}
                                        >
                                          <ActionGlyph action="showLetter" />
                                          {t(actionLabelKey(menuAction))}
                                        </DropdownMenuItem>
                                      )
                                    }
                                    const dialogKind: DutyCoverAction =
                                      menuAction === 'issue' ? 'letter' : (menuAction as DutyCoverAction)
                                    const isDanger = menuAction === 'return' || menuAction === 'cancel'
                                    return (
                                      <DropdownMenuItem
                                        key={menuAction}
                                        variant={isDanger ? 'danger' : 'default'}
                                        onSelect={() =>
                                          handleTriggerAction(
                                            cover,
                                            dialogKind,
                                            document.querySelector<HTMLElement>(`[data-cover-row="${cover.id}"]`),
                                          )
                                        }
                                      >
                                        <ActionGlyph action={menuAction} />
                                        {t(actionLabelKey(menuAction))}
                                      </DropdownMenuItem>
                                    )
                                  })}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            ))}
                        </span>
                      )}

                      {/* Phone-only line 2: number · type */}
                      <span
                        aria-hidden="true"
                        className="col-span-full row-start-2 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground lg:hidden"
                      >
                        <bdi dir="ltr" className="font-mono text-primary-text tabular-nums">
                          {cover.employee_id}
                        </bdi>
                        <span>·</span>
                        <span>{formatCoverTypeLabel(cover, i18n.language, t)}</span>
                      </span>

                      {/* Phone-only line 3: home → assignment */}
                      <span
                        aria-hidden="true"
                        className="col-span-full row-start-3 flex flex-wrap items-center gap-1.5 text-sm font-semibold text-foreground lg:hidden"
                      >
                        <bdi>{unitLabel(cover.home_unit?.trim(), t) || t('dutyLocations.unassigned')}</bdi>
                        <ArrowRight
                          className="size-3.5 shrink-0 text-muted-foreground rtl:rotate-180"
                          strokeWidth={2}
                          aria-hidden
                        />
                        <bdi>{unitLabel(cover.to_unit, t)}</bdi>
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}

            {tab === 'ended' && (
              <p className="flex items-start gap-2 px-3 py-3 text-xs text-muted-foreground lg:border-t lg:border-hairline lg:px-5">
                <Info className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.8} aria-hidden />
                <span>{t('dutyLocations.cover.manage.olderHistory')}</span>
              </p>
            )}
          </>
        )}
      </div>

      {/* Phone row actions bottom sheet */}
      {phoneMenuCover && (
        <RadixDialog.Root
          open
          onOpenChange={(open) => {
            if (!open) setPhoneMenuCoverId(null)
          }}
        >
          <RadixDialog.Portal>
            <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 motion-reduce:animate-none" />
            <RadixDialog.Content
              aria-describedby={undefined}
              className="bottom-sheet fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] flex-col rounded-t-2xl bg-surface shadow-2xl focus-visible:outline-none"
              onCloseAutoFocus={(event) => {
                if (phoneMenuClosingForTransitionRef.current) {
                  phoneMenuClosingForTransitionRef.current = false
                  event.preventDefault()
                  return
                }
                const target = phoneMenuTriggerRef.current?.isConnected
                  ? phoneMenuTriggerRef.current
                  : tabButtonRefs.current[tab]
                if (target?.isConnected) {
                  event.preventDefault()
                  target.focus()
                }
              }}
            >
              <header className="flex items-start justify-between gap-3 border-b border-hairline px-4 py-3.5">
                <div className="min-w-0">
                  <RadixDialog.Title className="text-base font-semibold text-primary-text">
                    {t('dutyLocations.cover.manage.actionsColumn')}
                  </RadixDialog.Title>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    <bdi>{pickEmployeeName(phoneMenuCover, i18n.language)}</bdi>
                  </p>
                </div>
                <RadixDialog.Close
                  aria-label={t('common.close')}
                  className="-me-1.5 -mt-1 inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-surface-tinted hover:text-foreground"
                >
                  <X className="size-4" strokeWidth={1.8} aria-hidden />
                </RadixDialog.Close>
              </header>
              <div className="space-y-1 overflow-y-auto px-3 py-3 pb-[max(0.75rem,var(--safe-bottom))]">
                {allowedCoverActions(phoneMenuCover, now, actionCaps).map((menuAction) => {
                  if (menuAction === 'openLetter' && phoneMenuCover.letter_book_id != null) {
                    return (
                      <Link
                        key={menuAction}
                        to={`/books/${phoneMenuCover.letter_book_id}`}
                        onClick={() => setPhoneMenuCoverId(null)}
                        className="flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-sm font-medium text-foreground hover:bg-surface-tinted"
                      >
                        <ActionGlyph action="openLetter" />
                        {t(actionLabelKey(menuAction))}
                      </Link>
                    )
                  }
                  if (menuAction === 'showLetter' && phoneMenuCover.letter_ref) {
                    return (
                      <button
                        key={menuAction}
                        type="button"
                        onClick={() => handleShowLetter(phoneMenuCover.letter_ref!)}
                        className="flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-sm font-medium text-foreground hover:bg-surface-tinted"
                      >
                        <ActionGlyph action="showLetter" />
                        {t(actionLabelKey(menuAction))}
                      </button>
                    )
                  }
                  const dialogKind: DutyCoverAction =
                    menuAction === 'issue' ? 'letter' : (menuAction as DutyCoverAction)
                  const isDanger = menuAction === 'return' || menuAction === 'cancel'
                  return (
                    <button
                      key={menuAction}
                      type="button"
                      onClick={() => handleTriggerAction(phoneMenuCover, dialogKind, phoneMenuTriggerRef.current)}
                      className={cn(
                        'flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-sm font-medium hover:bg-surface-tinted',
                        isDanger ? 'text-destructive-text' : 'text-foreground',
                      )}
                    >
                      <ActionGlyph action={menuAction} />
                      {t(actionLabelKey(menuAction))}
                    </button>
                  )
                })}
              </div>
            </RadixDialog.Content>
          </RadixDialog.Portal>
        </RadixDialog.Root>
      )}

      {/* Detail side sheet (phone full-screen) */}
      <DutyCoverDetailSheet
        cover={selectedCover}
        now={now}
        canManage={canManage}
        canOpenLetter={canOpenLetter}
        canIssueLetter={canIssueLetter}
        returnFocusRef={detailReturnRef}
        headingRef={detailHeadingRef}
        resolveCloseFocus={() => {
          if (pendingFocusLetterChipRef.current && letterChipRef.current?.isConnected) {
            pendingFocusLetterChipRef.current = false
            return letterChipRef.current
          }
          return null
        }}
        onClose={handleCloseDetail}
        onUnavailable={handleUnavailableDetail}
        onAction={(kind, trigger) => {
          if (selectedCover) handleTriggerAction(selectedCover, kind, trigger)
        }}
        onShowLetter={handleShowLetter}
      />

      {/* Lifecycle dialogs */}
      {dialogCover && activeDialog?.kind === 'extend' && (
        <DutyCoverExtendDialog
          cover={dialogCover}
          retryCover={retryCover}
          returnFocusRef={dialogReturnRef}
          fallbackFocusRef={activeTabRef}
          onClose={() => handleDialogClose(false)}
        />
      )}
      {dialogCover &&
        activeDialog &&
        activeDialog.kind !== 'extend' &&
        (activeDialog.kind !== 'letter' || (canIssueLetter && dialogCover.can_issue_letter)) && (
          <DutyCoverConfirmDialog
            cover={dialogCover}
            retryCover={retryCover}
            action={activeDialog.kind}
            returnFocusRef={dialogReturnRef}
            fallbackFocusRef={activeTabRef}
            onClose={() => handleDialogClose(false)}
            onCompleted={() => handleDialogClose(true)}
            onLetter={onLetterIssued}
          />
        )}
    </section>
  )
}
