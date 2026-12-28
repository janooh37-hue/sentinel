/**
 * Zod schema mirroring `EmployeeCreate` / `EmployeeUpdate`.
 *
 * Front-of-mind invariants:
 *   * Canonical statuses ("Active" | "Resigned" | "Terminated" | "Transferred" | "Loaned") — UI shows
 *     bilingual labels via i18n, but the wire/DB value is the English key.
 *   * status ∉ {Active, Loaned} ⇒ end_date is required (mirrors the Pydantic validator
 *     and v3.5.4's `_emp_sync_end_date_widget`). Failing this client-side
 *     gives an instant error while the server still validates.
 *   * status = Transferred ⇒ transfer_site is required; transfer_return_date
 *     is optional but must be after end_date (the effective date).
 *   * effective_date is the RETURN date recorded when a non-working employee
 *     is reactivated to Active/Loaned (write-only; the form clears it otherwise).
 */

import { z } from 'zod'

import { SCHEDULE_UNITS } from '@/lib/dutyUnits'
import { EMPLOYEE_SITES } from '@/lib/employeeSite'
import { EMPLOYEE_NUMBER } from '@/lib/gnumber'

export const EMPLOYEE_STATUSES = ['Active', 'Resigned', 'Terminated', 'Transferred', 'Loaned'] as const
export type EmployeeStatusKey = (typeof EMPLOYEE_STATUSES)[number]

/** Working statuses: Loaned behaves exactly like Active. */
export const isWorkingStatus = (s: string | null | undefined): boolean => s === 'Active' || s === 'Loaned'

// Strings come in as either ISO yyyy-MM-dd (HTML date input) or empty; we
// normalise empties to null so the API gets a clean shape.
const optionalDate = z
  .string()
  .trim()
  .max(10)
  .optional()
  .transform((v) => (v && v.length > 0 ? v : null))

const optionalText = (max = 256) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null))

/** Asked only for a new employee. An edit leaves it out entirely, because a `null`
 *  would clear the unit that Duty Locations keeps. */
const newPlace = z
  .string()
  .trim()
  .max(128)
  .optional()
  .transform((v) => v || undefined)

export const employeeFormSchema = z
  .object({
    id: z.string().trim().min(1, 'idRequired').max(16),
    name_en: z.string().trim().min(1, 'nameEnRequired').max(256),
    name_ar: optionalText(),
    dob: optionalDate,
    doj: optionalDate,
    doj_company: optionalDate,
    status: z.enum(EMPLOYEE_STATUSES),
    end_date: optionalDate,
    transfer_site: optionalText(128),
    transfer_return_date: optionalDate,
    effective_date: optionalDate,
    site: z.enum(EMPLOYEE_SITES),
    department: optionalText(128),
    duty_unit: newPlace,
    duty_post: newPlace,
    works_with: z.enum(SCHEDULE_UNITS).optional(),
    position: optionalText(128),
    position_ar: optionalText(128),
    other: optionalText(),
    notes: optionalText(2048),
    passport_no: optionalText(64),
    uae_id_no: optionalText(32),
    nationality: optionalText(64),
    contact: optionalText(64),
    msg_language: z.enum(['ar', 'en']).default('ar'),
    passport_expiry: optionalDate,
    uae_id_expiry: optionalDate,
  })
  .superRefine((data, ctx) => {
    if (!isWorkingStatus(data.status) && !data.end_date) {
      ctx.addIssue({
        code: 'custom',
        path: ['end_date'],
        message: 'endDateRequired',
      })
    }
    if (data.status === 'Transferred') {
      if (!data.transfer_site) {
        ctx.addIssue({ code: 'custom', path: ['transfer_site'], message: 'transferSiteRequired' })
      }
      // ISO yyyy-MM-dd strings compare correctly as text.
      if (data.transfer_return_date && data.end_date && data.transfer_return_date <= data.end_date) {
        ctx.addIssue({
          code: 'custom',
          path: ['transfer_return_date'],
          message: 'returnAfterEffective',
        })
      }
    }
  })

/** A new employee's number must be valid; an existing one is changed only by its own workflow. */
export const employeeCreateSchema = employeeFormSchema
  .refine((data) => EMPLOYEE_NUMBER.test(data.id), { path: ['id'], message: 'employeeNumber' })
  .refine((data) => !data.duty_post || data.duty_unit, { path: ['duty_unit'], message: 'unitRequired' })

export type EmployeeFormValues = z.input<typeof employeeFormSchema>
export type EmployeeFormOutput = z.output<typeof employeeFormSchema>
