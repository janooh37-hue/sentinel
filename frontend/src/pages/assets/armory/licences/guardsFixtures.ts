import type { ArmoryGuardRead, ArmoryPersonCandidateRead } from '@/lib/api'

import { holder } from '../armoryFixtures'

export const testGuard: ArmoryGuardRead = {
  person: holder,
  qualification: {
    version: 3, course_round: 4, licence_number: 'TEST-LICENCE-A', licence_expires_on: '2032-05-28',
    licence_status: 'expiring', licence_days_left: 10, updated_at: '2031-04-02T09:00:00Z',
  },
  firearms_out: 0,
}

export const testEmployee: ArmoryGuardRead = {
  person: { ...holder, employee_id: 'T-0002', name_en: 'Test Employee Two', name_ar: 'موظف الاختبار الثاني' },
  qualification: {
    version: 0, course_round: null, licence_number: null, licence_expires_on: null,
    licence_status: 'missing', licence_days_left: null, updated_at: null,
  },
  firearms_out: 0,
}

export const testCandidate: ArmoryPersonCandidateRead = {
  person: testEmployee.person, course_round: null, licence_status: 'missing', licence_expires_on: null,
}

export const testFormerGuard: ArmoryGuardRead = {
  person: { ...holder, employee_id: 'T-0003', name_en: 'Test Former Guard', name_ar: 'حارس اختبار سابق', is_former: true },
  qualification: testGuard.qualification,
  firearms_out: 2,
}
