import { request } from '@/lib/api'
import type { components } from '@/lib/api.types'

export type OrgSchema = components['schemas']
export type AdminData = OrgSchema['OrgAdminRead']
export type Department = OrgSchema['OrgDepartmentRead']
export type Designation = OrgSchema['OrgDesignationRead']
export type OrgLevel = OrgSchema['OrgDesignationWrite']['level']

const base = '/book-post/org'
const put = <T>(path: string, body: T) => request<void>('PUT', `${base}/${path}`, body)

export const orgApi = {
  admin: (signal: AbortSignal) => request<AdminData>('GET', `${base}/admin`, undefined, signal),
  department: (body: OrgSchema['OrgDepartmentWrite']) => put('departments', body),
  changeDepartment: (body: OrgSchema['OrgDepartmentChange']) => put('department-status', body),
  dutyRule: (body: OrgSchema['OrgDutyRuleWrite']) => put('duty-rules', body),
  membership: (body: OrgSchema['OrgMembershipWrite']) => put('memberships', body),
  removeMembership(department: string, userId: number) {
    const params = new URLSearchParams({ department, user_id: String(userId) })
    return request<void>('DELETE', `${base}/memberships?${params}`)
  },
  memberRole: (body: OrgSchema['OrgMemberRoleWrite']) => put('member-roles', body),
  designation: (body: OrgSchema['OrgDesignationWrite']) => put('designations', body),
  directRule: (body: OrgSchema['OrgDirectRuleWrite']) => put('direct-rules', body),
  reporting: (body: OrgSchema['OrgReportingWrite']) => put('reporting', body),
  preview: (body: OrgSchema['OrgRoutePreviewWrite']) => request<OrgSchema['OrgRoutePreview']>('POST', `${base}/route-preview`, body),
  audit: (offset: number, signal: AbortSignal) => request<OrgSchema['OrgAuditEvent'][]>(
    'GET', `${base}/settings-audit?offset=${offset}`, undefined, signal,
  ),
}
