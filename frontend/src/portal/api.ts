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

// Memory only. A cookie change in another tab must never reassign a draft in this tab.
const PAGE_HEADER = 'X-Portal-Page'
let pageMarker: string | null = null

async function request(method: string, path: string, body?: unknown): Promise<Response> {
  const form = body instanceof FormData
  const headers = new Headers()
  if (body !== undefined && !form) headers.set('content-type', 'application/json')
  if (pageMarker) headers.set(PAGE_HEADER, pageMarker)
  let res: Response
  try {
    res = await fetch(`/api/v1/portal/${path}`, {
      method,
      cache: 'no-store',
      headers,
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    })
  } catch {
    throw new PortalError(0, 'OFFLINE')
  }
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as { error?: { code?: string } } | null
    throw new PortalError(res.status, problem?.error?.code ?? 'UNKNOWN')
  }
  const marker = res.headers.get(PAGE_HEADER)
  if (marker && (!pageMarker || path === 'sign-in' || path === 'sign-in/id' || path === 'unlock')) {
    pageMarker = marker
  }
  return res
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await request(method, path, body)
  return (res.status === 204 ? undefined : await res.json()) as T
}

// The browser applies Set-Cookie before JavaScript sees a response. Order all
// cookie changes, including logout, so an earlier answer cannot win a race.
let sessionChanges = Promise.resolve()
function changeSession<T>(path: string, body?: unknown): Promise<T> {
  const result = sessionChanges.then(() => call<T>('POST', path, body))
  // Return the original result to its caller. A refusal cannot block the next sign-in.
  sessionChanges = result.then(() => undefined, () => undefined)
  return result
}

export const portal = {
  askCode: (employee_number: string) =>
    call<S['PortalCodeOut']>('POST', 'code', { employee_number }),
  checkCode: (body: S['PortalCheckIn']) => call<S['PortalCheckOut']>('POST', 'code/check', body),
  signIn: (body: S['PortalCheckIn'] & { id_digits?: string }) => changeSession<void>('sign-in', body),
  signInWithId: (body: S['PortalIdSignInIn']) => changeSession<S['PortalIdSignInOut']>('sign-in/id', body),
  unlockOptions: (credential_id: string) =>
    call<S['PortalKeyOptions']>('POST', 'unlock/options', { credential_id }),
  unlock: (credential: unknown) => changeSession<void>('unlock', { credential }),
  logout: () => changeSession<void>('logout'),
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
  photo: async (version: string) => (await request('GET', `photo?v=${encodeURIComponent(version)}`)).blob(),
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
