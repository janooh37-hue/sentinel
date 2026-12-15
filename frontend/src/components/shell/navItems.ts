import {
  Boxes,
  BookText,
  Car,
  CalendarDays,
  FileText,
  LayoutDashboard,
  Mail,
  ShieldCheck,
  Users,
  type LucideIcon,
} from 'lucide-react'

import { FRIDAY_DUTY_MANAGE_CAP } from '@/lib/fridayDutyAccess'

export interface NavItem {
  to: string
  key: string
  Icon: LucideIcon
  /** Optional capability gate. When set, only users with this capability see the item. */
  cap?: string
  caps?: readonly string[]
  anyCaps?: readonly string[]
  /** Independent capability that also opens this shared destination. */
  alternativeCap?: string
  group: 'desk' | 'operations'
}

export const NAV_ITEMS: readonly NavItem[] = [
  { group: 'desk', to: '/', key: 'nav.dashboard', Icon: LayoutDashboard },
  { group: 'desk', to: '/employees', key: 'nav.employees', Icon: Users, cap: 'employees.view' },
  {
    group: 'desk', to: '/services', key: 'nav.services', Icon: FileText,
    caps: ['documents.generate', 'books.view'], alternativeCap: FRIDAY_DUTY_MANAGE_CAP,
  },
  { group: 'desk', to: '/books', key: 'nav.records', Icon: BookText, cap: 'books.view' },
  { group: 'desk', to: '/ledger', key: 'nav.ledger', Icon: Mail, anyCaps: ['ledger.view', 'books.view'] },
  { group: 'operations', to: '/leaves', key: 'nav.leaves', Icon: CalendarDays, cap: 'leaves.view' },
  { group: 'operations', to: '/vehicles', key: 'nav.vehicles', Icon: Car, cap: 'vehicles.view' },
  { group: 'operations', to: '/holdings', key: 'nav.assets', Icon: Boxes, anyCaps: ['store.view', 'uniform.view', 'armory.view'] },
  { group: 'operations', to: '/permits', key: 'nav.permits', Icon: ShieldCheck, cap: 'permits.view' },
]
