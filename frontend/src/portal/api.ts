/**
 * The employee page's own small client. It shares only types with the staff app,
 * so this page can live on its own address without carrying the staff code.
 */
import type { components } from '@/lib/api.types'

type S = components['schemas']
export type Me = S['PortalMe']
export type MyLeave = S['PortalLeave']
export type MyViolation = S['PortalViolation']
export type MyAttendance = S['PortalAttendance']
export type MyRequest = S['PortalRequestRead']
export type MyPhone = S['PortalPhoneRead']
export type Service = S['PortalServiceRead']
export type ServiceField = S['PortalServiceField']
export type ServicePaper = S['PortalServicePaper']
export type DocType = S['PortalDocument']['doc_type']

export class PortalError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string) {
    super(code)
    this.status = status
    this.code = code
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const form = body instanceof FormData
  let res: Response
  try {
    res = await fetch(`/api/v1/portal/${path}`, {
      method,
      cache: 'no-store',
      headers: body === undefined || form ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    })
  } catch {
    throw new PortalError(0, 'OFFLINE')
  }
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as { error?: { code?: string } } | null
    throw new PortalError(res.status, problem?.error?.code ?? 'UNKNOWN')
  }
  return (res.status === 204 ? undefined : await res.json()) as T
}

export const portal = {
  askCode: (employee_number: string) =>
    call<S['PortalCodeOut']>('POST', 'code', { employee_number }),
  checkCode: (body: S['PortalCheckIn']) => call<S['PortalCheckOut']>('POST', 'code/check', body),
  signIn: (body: S['PortalCheckIn'] & { id_digits?: string }) => call<void>('POST', 'sign-in', body),
  signInWithId: (body: S['PortalIdSignInIn']) => call<S['PortalIdSignInOut']>('POST', 'sign-in/id', body),
  unlockOptions: (credential_id: string) =>
    call<S['PortalKeyOptions']>('POST', 'unlock/options', { credential_id }),
  unlock: (credential: unknown) => call<void>('POST', 'unlock', { credential }),
  logout: () => call<void>('POST', 'logout'),
  me: () => call<Me>('GET', 'me'),
  leaves: () => call<MyLeave[]>('GET', 'leaves'),
  violations: () => call<MyViolation[]>('GET', 'violations'),
  attendance: (month: string) => call<MyAttendance>('GET', `attendance?month=${month}`),
  requests: () => call<MyRequest[]>('GET', 'requests'),
  services: () => call<Service[]>('GET', 'services'),
  ask: (
    key: string,
    values: Record<string, string>,
    papers: (readonly [string, Blob])[],
    lacking: string[],
  ) => {
    const form = new FormData()
    form.append('values', JSON.stringify(values))
    for (const [name, blob] of papers) {
      form.append('paper_keys', name)
      form.append('papers', blob, name)
    }
    for (const name of lacking) form.append('lacking', name)
    return call<MyRequest>('POST', `services/${key}`, form)
  },
  photoUrl: (version: string) => `/api/v1/portal/photo?v=${encodeURIComponent(version)}`,
  askPhoto: (file: Blob) => {
    const form = new FormData()
    form.append('file', file, 'photo.jpg')
    return call<MyRequest>('POST', 'photo', form)
  },
  askMobile: (mobile: string) => call<MyRequest>('POST', 'mobile', { mobile }),
  sendDocument: (doc_type: DocType, expiry_date: string, number: string, file: Blob) => {
    const form = new FormData()
    form.append('doc_type', doc_type)
    form.append('expiry_date', expiry_date)
    form.append('number', number)
    form.append('file', file, doc_type)
    return call<MyRequest>('POST', 'documents', form)
  },
  phones: () => call<MyPhone[]>('GET', 'phones'),
  phoneOptions: () => call<S['PortalKeyOptions']>('POST', 'phones/options'),
  addPhone: (credential: unknown) => call<void>('POST', 'phones', { credential }),
  removePhone: (id: number) => call<void>('POST', `phones/${id}/remove`),
}
