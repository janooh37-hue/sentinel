import { FileInput, Hourglass, Inbox, ScanLine, Settings } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

import { BOOKS_LEDGER_CAP, EMAIL_CAP, RECORDS_CAP } from '@/lib/paperAccess'
import { NAV_ITEMS, type NavItem } from './navItems'

export type WaitingSignalId = 'approvals' | 'scanback' | 'ledgerUnread' | 'inbox'

type NavGate = Pick<NavItem, 'cap' | 'caps' | 'anyCaps' | 'canOpen'>

export interface DockEntry extends NavGate {
  id: string
  kind: 'section' | 'signal'
  labelKey: string
  Icon: LucideIcon
  to: string
  signal?: WaitingSignalId
}

export const SECTION_ENTRIES: readonly DockEntry[] = [
  ...NAV_ITEMS.map(
    ({ to, key, Icon, cap, caps, anyCaps, canOpen }): DockEntry => ({
      id: `sec:${to}`,
      kind: 'section',
      labelKey: key,
      to,
      Icon,
      cap,
      caps,
      anyCaps,
      canOpen,
    }),
  ),
  {
    id: 'sec:/settings',
    kind: 'section',
    labelKey: 'nav.settings',
    Icon: Settings,
    to: '/settings',
    cap: 'settings.view',
  },
]

export const SIGNAL_ENTRIES: readonly DockEntry[] = [
  {
    id: 'sig:approvals',
    kind: 'signal',
    labelKey: 'nav.signals.approvals',
    Icon: Hourglass,
    to: '/books/approvals',
    // No static capability gate: available whenever the caller's approvals
    // summary shows sent access or any received kind — assignment-aware,
    // resolved by the caller with `isApprovalsSignalAvailable`, not here.
    signal: 'approvals',
  },
  {
    id: 'sig:scanback',
    kind: 'signal',
    labelKey: 'nav.signals.scanback',
    Icon: ScanLine,
    to: '/scan-back',
    caps: [RECORDS_CAP, 'books.edit'],
    signal: 'scanback',
  },
  {
    id: 'sig:ledgerUnread',
    kind: 'signal',
    labelKey: 'nav.signals.ledgerUnread',
    Icon: Inbox,
    to: '/ledger/email',
    cap: EMAIL_CAP,
    signal: 'ledgerUnread',
  },
  {
    id: 'sig:inbox',
    kind: 'signal',
    labelKey: 'books.inbox.sentToMe',
    Icon: FileInput,
    to: '/ledger?tab=books&scope=incoming',
    cap: BOOKS_LEDGER_CAP,
    signal: 'inbox',
  },
]

export const DEFAULT_SLOT_IDS: readonly string[] = [
  'sec:/',
  'sec:/employees',
  'sec:/services',
  'sec:/books',
]

export const NAV_SLOTS_STORAGE_KEY = 'gssg.nav.slots'

const entriesById = Object.fromEntries(
  [...SECTION_ENTRIES, ...SIGNAL_ENTRIES].map((entry) => [entry.id, entry]),
) as Record<string, DockEntry>

interface StoredSlotIds {
  v: 1
  ids: string[]
}

export function entryById(id: string): DockEntry | undefined {
  return entriesById[id]
}

export function isNavEntryAllowed(
  entry: NavGate,
  has: (capability: string) => boolean,
  scoped = false,
): boolean {
  if (!scoped && entry.canOpen) return entry.canOpen(has)
  return (!entry.cap || has(entry.cap)) && (!entry.caps || entry.caps.every(has)) &&
    (!entry.anyCaps || entry.anyCaps.some(has))
}

/** The `sig:approvals` entry has no static capability gate (see above) — it
 *  is available whenever the caller's approvals summary shows sent access or
 *  any received (sign/review) kind, never merely `books.approve`. */
export function isApprovalsSignalAvailable(
  summary: { can_view_sent: boolean; available_received_kinds?: readonly string[] } | undefined,
): boolean {
  return summary != null && (summary.can_view_sent || (summary.available_received_kinds?.length ?? 0) > 0)
}

function normalizeSlotIds(ids: readonly unknown[]): string[] {
  if (ids.length < DEFAULT_SLOT_IDS.length) return [...DEFAULT_SLOT_IDS]
  const trimmed = ids.slice(0, DEFAULT_SLOT_IDS.length)

  // Services moved from /application to /services; keep a customised dock slot.
  const normalized = trimmed
    .map((id) => (id === 'sec:/application' ? 'sec:/services' : id))
    .map((id, index) => (typeof id === 'string' && entryById(id) ? id : DEFAULT_SLOT_IDS[index]))

  return new Set(normalized).size === DEFAULT_SLOT_IDS.length ? normalized : [...DEFAULT_SLOT_IDS]
}

export function loadSlotIds(): string[] {
  if (typeof window === 'undefined') return [...DEFAULT_SLOT_IDS]

  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(NAV_SLOTS_STORAGE_KEY) ?? 'null')
    if (
      !stored ||
      typeof stored !== 'object' ||
      (stored as Partial<StoredSlotIds>).v !== 1 ||
      !Array.isArray((stored as Partial<StoredSlotIds>).ids)
    ) {
      return [...DEFAULT_SLOT_IDS]
    }

    return normalizeSlotIds((stored as StoredSlotIds).ids)
  } catch {
    return [...DEFAULT_SLOT_IDS]
  }
}

export function saveSlotIds(ids: string[]): void {
  if (typeof window === 'undefined') return

  try {
    window.localStorage.setItem(
      NAV_SLOTS_STORAGE_KEY,
      JSON.stringify({ v: 1, ids: normalizeSlotIds(ids) } satisfies StoredSlotIds),
    )
  } catch {
    // Storage may be unavailable (for example, private browsing); the dock stays usable for this visit.
  }
}

export function placeEntry(ids: string[], slotIndex: number, entryId: string): string[] {
  const next = normalizeSlotIds(ids)
  if (!entryById(entryId) || slotIndex < 0 || slotIndex >= next.length) return next

  const previousIndex = next.indexOf(entryId)
  if (previousIndex >= 0) {
    ;[next[slotIndex], next[previousIndex]] = [next[previousIndex], next[slotIndex]]
  } else {
    next[slotIndex] = entryId
  }

  return next
}

export function resetSlot(ids: string[], slotIndex: number): string[] {
  return placeEntry(ids, slotIndex, DEFAULT_SLOT_IDS[slotIndex] ?? '')
}
