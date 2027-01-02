import type { CapabilityRead, PermissionEffect } from './api'
import { DUTY_COVER_MANAGE_CAP } from './dutyCover'
import { FRIDAY_DUTY_MANAGE_CAP, FRIDAY_DUTY_VIEW_CAP } from './fridayDutyAccess'
import { BOOKS_LEDGER_CAP, EMAIL_CAP, RECORDS_CAP } from './paperAccess'

const SERVICE = 'books.service.'
const SERVICE_RECORDS = 'books.servicerecords.'
const RECORD_CATEGORY = 'books.category.'
const WRITE_CATEGORY = 'books.writecategory.'

export const GENERATE_CAP = 'documents.generate'

/** One write: `null` clears the person's own setting so the role decides again. */
export interface PermissionChange {
  capability: string
  effect: PermissionEffect | null
}

export interface AccessState {
  effective: ReadonlySet<string>
  roleDefaults: ReadonlySet<string>
  /** The most a fixed-scope role can hold; null when the role has no ceiling. */
  ceiling: ReadonlySet<string> | null
}

export interface PermissionGroupSpec {
  id: string
  /** Opens the service or page; the switch on the group's header. */
  main?: string
  actions?: readonly string[]
  /** Turning the header off also turns off every action inside. */
  exclusive?: boolean
  services?: readonly string[]
  /** Also takes every service no other group names. */
  otherServices?: boolean
  recordCategories?: boolean
  writeCategories?: boolean
  fridayDuty?: boolean
}

/** Every permission sits under the service it belongs to, most-used first. */
const GROUPS: readonly PermissionGroupSpec[] = [
  { id: 'booksLedger', main: BOOKS_LEDGER_CAP, actions: ['books.ledger_team', 'books.routing_admin'] },
  // A tab of the Ledger page, so it sits beside it.
  {
    id: 'email',
    main: EMAIL_CAP,
    actions: ['ledger.create', 'ledger.edit', 'ledger.send', 'ledger.delete', 'email.manage'],
    exclusive: true,
  },
  {
    id: 'generalBook',
    services: ['General Book', 'Report'],
    actions: ['books.create', 'books.author', 'books.edit', 'books.submit', 'books.templates'],
    writeCategories: true,
  },
  {
    id: 'records',
    main: RECORDS_CAP,
    actions: ['books.approve', 'books.delete', 'books.delete_voided', 'books.override_state', 'books.secret'],
    services: ['other'],
    recordCategories: true,
  },
  {
    id: 'services',
    main: GENERATE_CAP,
    actions: ['documents.scan', 'submitters.manage', 'editor_templates.manage'],
    otherServices: true,
  },
  {
    id: 'employees',
    main: 'employees.view',
    actions: ['employees.create', 'employees.edit', 'employees.change_id', 'employees.vault.manage', 'employees.notify'],
    exclusive: true,
  },
  { id: 'expiry', main: 'expiry.view' },
  { id: 'leaves', main: 'leaves.view', actions: ['leaves.create', 'leaves.edit', 'leaves.delete'], exclusive: true },
  { id: 'timesheet', main: 'timesheet.view', actions: ['timesheet.edit'], exclusive: true },
  {
    id: 'duty',
    fridayDuty: true,
    actions: [
      'documents.duty_transfer',
      DUTY_COVER_MANAGE_CAP,
      'workforce.self.view',
      'workforce.dashboard.view',
      'workforce.people.view',
      'workforce.attendance.review',
      'workforce.attendance.correct',
      'workforce.schedule.manage',
      'workforce.policy.manage',
      'workforce.integration.manage',
    ],
  },
  { id: 'training', main: 'training.view', actions: ['training.manage'], exclusive: true },
  {
    id: 'violations',
    main: 'violations.view',
    actions: ['violations.create', 'violations.edit', 'violations.delete'],
    exclusive: true,
  },
  { id: 'inmateStatistics', actions: ['inmate_statistics.review', 'inmate_statistics.approve'] },
  {
    id: 'permits',
    main: 'permits.view',
    actions: ['permits.create', 'permits.edit', 'permits.revoke', 'permits.delete'],
    exclusive: true,
  },
  {
    id: 'vehicles',
    main: 'vehicles.view',
    actions: ['vehicles.edit', 'vehicles.delete'],
    services: ['Vehicle Fines', 'Vehicle Accident Report', 'Vehicle Mileage Log'],
    exclusive: true,
  },
  { id: 'store', main: 'store.view', actions: ['store.edit'], exclusive: true },
  { id: 'uniform', main: 'uniform.view', actions: ['uniform.edit'], exclusive: true },
  { id: 'armory', main: 'armory.view', actions: ['armory.edit'], exclusive: true },
  { id: 'messages', actions: ['messages.broadcast', 'messages.templates'] },
  { id: 'portal', main: 'portal.manage', exclusive: true },
  { id: 'settings', main: 'settings.view', actions: ['settings.edit'], exclusive: true },
  { id: 'app', actions: ['app.access', 'feedback.manage', 'users.manage', 'system.admin'] },
]

export interface PermissionGroup {
  id: string
  main: string | null
  exclusive: boolean
  actions: string[]
  services: string[]
  recordCategories: string[]
  writeCategories: string[]
  fridayDuty: boolean
}

export const serviceCap = (service: string): string => `${SERVICE}${service}`
export const serviceRecordsCap = (service: string): string => `${SERVICE_RECORDS}${service}`
export const recordCategoryCap = (code: string): string => `${RECORD_CATEGORY}${code}`
export const writeCategoryCap = (code: string): string => `${WRITE_CATEGORY}${code}`

/**
 * The groups this account can be given, from the live catalog. A permission no
 * group names still appears, under `more`, so a new one is never unreachable.
 */
export function buildPermissionGroups(
  catalog: readonly CapabilityRead[],
  access: AccessState,
): PermissionGroup[] {
  // A sensitive permission comes from the role only: it can be taken away here, never given.
  const offered = new Set(
    catalog
      .filter(
        (entry) =>
          (access.ceiling === null || access.ceiling.has(entry.id)) &&
          (!entry.sensitive || access.roleDefaults.has(entry.id)),
      )
      .map((entry) => entry.id),
  )
  const withPrefix = (prefix: string): string[] =>
    catalog
      .filter((entry) => entry.id.startsWith(prefix) && offered.has(entry.id))
      .map((entry) => entry.id.slice(prefix.length))
  const services = withPrefix(SERVICE)
  const named = new Set(GROUPS.flatMap((group) => group.services ?? []))
  const placed = new Set<string>([
    ...GROUPS.flatMap((group) => [...(group.main ? [group.main] : []), ...(group.actions ?? [])]),
    FRIDAY_DUTY_VIEW_CAP,
    FRIDAY_DUTY_MANAGE_CAP,
  ])
  const isFamily = (id: string): boolean =>
    [SERVICE, SERVICE_RECORDS, RECORD_CATEGORY, WRITE_CATEGORY].some((prefix) => id.startsWith(prefix))

  const groups = GROUPS.map(
    (group): PermissionGroup => ({
      id: group.id,
      main: group.main && offered.has(group.main) ? group.main : null,
      exclusive: group.exclusive ?? false,
      actions: (group.actions ?? []).filter((id) => offered.has(id)),
      services: [
        ...(group.services ?? []).filter((id) => services.includes(id)),
        ...(group.otherServices ? services.filter((id) => !named.has(id)) : []),
      ],
      recordCategories: group.recordCategories ? withPrefix(RECORD_CATEGORY) : [],
      writeCategories: group.writeCategories ? withPrefix(WRITE_CATEGORY) : [],
      fridayDuty: Boolean(group.fridayDuty) && offered.has(FRIDAY_DUTY_MANAGE_CAP),
    }),
  )
  groups.push({
    id: 'more',
    main: null,
    exclusive: false,
    actions: catalog.map((entry) => entry.id).filter((id) => offered.has(id) && !placed.has(id) && !isFamily(id)),
    services: [],
    recordCategories: [],
    writeCategories: [],
    fridayDuty: false,
  })
  return groups.filter((group) => groupCapabilities(group).length > 0)
}

export function groupCapabilities(group: PermissionGroup): string[] {
  return [
    ...(group.main ? [group.main] : []),
    ...group.actions,
    ...(group.fridayDuty ? [FRIDAY_DUTY_VIEW_CAP, FRIDAY_DUTY_MANAGE_CAP] : []),
    ...group.services.flatMap((id) => [serviceCap(id), serviceRecordsCap(id)]),
    ...group.recordCategories.map(recordCategoryCap),
    ...group.writeCategories.map(writeCategoryCap),
  ]
}

/** "Create records" brings "Edit own papers" unless it is denied. So that row reads on with
 *  it, and switching it off stores the denial. */
export function withOwnPapers(access: AccessState, denied: boolean): AccessState {
  if (!access.effective.has('books.create')) return access
  const effective = new Set(access.effective)
  if (!denied) effective.add('books.author')
  return { ...access, effective, roleDefaults: new Set([...access.roleDefaults, 'books.author']) }
}

/** Effects are relative to the role, so choosing what the role already gives clears the setting. */
export function permissionChange(
  capability: string,
  granted: boolean,
  roleDefaults: ReadonlySet<string>,
): PermissionChange {
  const effect = granted === roleDefaults.has(capability) ? null : granted ? 'grant' : 'deny'
  return { capability, effect }
}

/** What the header switch writes. Turning an exclusive group on leaves its actions to the role. */
export function mainSwitchChanges(
  group: PermissionGroup,
  granted: boolean,
  roleDefaults: ReadonlySet<string>,
): PermissionChange[] {
  if (group.main === null) return []
  return [
    permissionChange(group.main, granted, roleDefaults),
    ...(group.exclusive
      ? group.actions.map((id) => permissionChange(id, granted && roleDefaults.has(id), roleDefaults))
      : []),
  ]
}

export function applyPermissionChanges(
  effective: ReadonlySet<string>,
  changes: readonly PermissionChange[],
  roleDefaults: ReadonlySet<string>,
): Set<string> {
  const next = new Set(effective)
  for (const { capability, effect } of changes) {
    if (effect === 'grant' || (effect === null && roleDefaults.has(capability))) next.add(capability)
    else next.delete(capability)
  }
  return next
}

/** The settings that turn the role's defaults into `effective`. */
export function permissionOverrides(
  effective: ReadonlySet<string>,
  roleDefaults: ReadonlySet<string>,
): Array<{ capability: string; effect: PermissionEffect }> {
  return [
    ...[...effective].filter((id) => !roleDefaults.has(id)).map((capability) => ({ capability, effect: 'grant' as const })),
    ...[...roleDefaults].filter((id) => !effective.has(id)).map((capability) => ({ capability, effect: 'deny' as const })),
  ]
}

const LEDGER_WRITER_CAPS: readonly string[] = [
  'app.access',
  BOOKS_LEDGER_CAP,
  'books.ledger_team',
  GENERATE_CAP,
  'books.create',
  'books.edit',
  'books.submit',
  'settings.view',
  'workforce.self.view',
  serviceCap('General Book'),
  serviceRecordsCap('General Book'),
  serviceCap('Report'),
  serviceRecordsCap('Report'),
]

/** Books Ledger, General Book and Report, and nothing else: no Records, no Email. */
export function ledgerWriterAccess(catalog: readonly CapabilityRead[]): Set<string> {
  return new Set(
    catalog
      .map((entry) => entry.id)
      .filter(
        (id) =>
          LEDGER_WRITER_CAPS.includes(id) || id.startsWith(RECORD_CATEGORY) || id.startsWith(WRITE_CATEGORY),
      ),
  )
}

/**
 * Another person's access as a starting point. Access they hold only for a set
 * time, Secret clearance and role-only permissions are never copied.
 */
export function copiedAccess(
  source: { effective: readonly string[]; temporary: readonly string[] },
  catalog: readonly CapabilityRead[],
  roleDefaults: ReadonlySet<string>,
): Set<string> {
  const temporary = new Set(source.temporary)
  const offered = new Set(
    catalog
      .filter((entry) => entry.id !== 'books.secret' && (!entry.sensitive || roleDefaults.has(entry.id)))
      .map((entry) => entry.id),
  )
  return new Set(source.effective.filter((id) => offered.has(id) && !temporary.has(id)))
}
