import {
  Boxes,
  BookText,
  Car,
  CalendarDays,
  FileText,
  MapPin,
  LayoutDashboard,
  ListTodo,
  MessageCircleQuestion,
  MessagesSquare,
  ShieldCheck,
  Users,
  type LucideIcon,
} from 'lucide-react'

import { DUTY_LOCATIONS_PATH } from '@/lib/dutyCover'
import { BOOKS_LEDGER_CAP, EMAIL_CAP, RECORDS_CAP } from '@/lib/paperAccess'
import { canOpenServiceCatalog } from '@/lib/servicePermissions'

export interface NavItem {
  to: string
  key: string
  Icon: LucideIcon
  /** Optional capability gate. When set, only users with this capability see the item. */
  cap?: string
  caps?: readonly string[]
  anyCaps?: readonly string[]
  /** Independent gate that also opens this shared destination (document catalog OR standalone services). */
  canOpen?: (has: (capability: string) => boolean) => boolean
  group: 'desk' | 'operations'
  /** Listed under All sections, but not in the top bar. */
  menuOnly?: boolean
}

export const DUTY_LOCATIONS_NAV_ITEM: NavItem = {
  group: 'desk',
  to: DUTY_LOCATIONS_PATH,
  key: 'employees.sectionTabs.dutyLocations',
  Icon: MapPin,
}

export const NAV_ITEMS: readonly NavItem[] = [
  { group: 'desk', to: '/', key: 'nav.dashboard', Icon: LayoutDashboard },
  { group: 'desk', to: '/today', key: 'nav.today', Icon: ListTodo, cap: 'app.access', menuOnly: true },
  { group: 'desk', to: '/employees', key: 'nav.employees', Icon: Users, cap: 'employees.view' },
  {
    group: 'desk', to: '/services', key: 'nav.services', Icon: FileText,
    caps: ['documents.generate', RECORDS_CAP], canOpen: canOpenServiceCatalog,
  },
  { group: 'desk', to: '/books', key: 'nav.records', Icon: BookText, cap: RECORDS_CAP },
  { group: 'desk', to: '/ledger', key: 'nav.ledger', Icon: MessagesSquare, anyCaps: [BOOKS_LEDGER_CAP, EMAIL_CAP] },
  { group: 'operations', to: '/leaves', key: 'nav.leaves', Icon: CalendarDays, cap: 'leaves.view' },
  { group: 'operations', to: '/vehicles', key: 'nav.vehicles', Icon: Car, cap: 'vehicles.view' },
  { group: 'operations', to: '/holdings', key: 'nav.assets', Icon: Boxes, anyCaps: ['store.view', 'uniform.view', 'armory.view'] },
  { group: 'operations', to: '/permits', key: 'nav.permits', Icon: ShieldCheck, cap: 'permits.view' },
  { group: 'operations', to: '/employee-requests', key: 'nav.employeeRequests', Icon: MessageCircleQuestion, cap: 'portal.manage' },
]
