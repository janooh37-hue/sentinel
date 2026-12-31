/**
 * The employee page's own small client. It shares only types with the staff app,
 * so this page can live on its own address without carrying the staff code.
 */
import type { components } from '@/lib/api.types'

import * as session from './session'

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

interface Sent {
  res: Response
  marker: string | null
}

async function send(
  method: string,
  path: string,
  body?: unknown,
  overrideMarker?: string | null,
): Promise<Sent> {
  const form = body instanceof FormData
  const headers = new Headers()
  if (body !== undefined && !form) headers.set('content-type', 'application/json')
  const marker = overrideMarker !== undefined ? overrideMarker : session.sessionMarker()
  if (marker) headers.set(session.PAGE_HEADER, marker)
  const started = Date.now()
  const refresh = session.whileCurrent(session.adoptMarker)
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
  // An authenticated validation error also touches the server's idle clock.
  const returned = res.headers.get(session.PAGE_HEADER)
  if (returned && (path === 'me' || marker === returned)) {
    const seconds = res.headers.get('X-Portal-Seconds-Left')
    refresh(returned, started, seconds === null ? undefined : Number(seconds))
  }
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as { error?: { code?: string } } | null
    throw new PortalError(res.status, problem?.error?.code ?? 'UNKNOWN')
  }
  return { res, marker: returned }
}

async function read<T>({ res }: Sent): Promise<T> {
  return (res.status === 204 ? undefined : await res.json()) as T
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  return read<T>(await send(method, path, body))
}

interface OpenOptions<T> {
  /** Whether the sign-in or unlock answer is still wanted for the page that asked. */
  stillWanted?: () => boolean
  /** Only phone approval can answer successfully without opening a page. */
  withoutSession?: (value: T) => boolean
}

/** Cookie-changing calls run in order. An unwanted opened session is closed in its own slot. */
function changeSession<T>(path: string, body: unknown, options: OpenOptions<T>): Promise<T> {
  return session.exclusive(async () => {
    const pending = session.pendingExit()
    if (pending) {
      session.requireExit(pending)
      throw new PortalError(0, pending)
    }
    const sent = await send('POST', path, body)
    if (!sent.marker) {
      const value = await read<T>(sent)
      if (options.withoutSession?.(value)) return value
      throw new PortalError(0, 'UNKNOWN')
    }
    // Set-Cookie takes effect at the headers. Keep the page closed until the
    // complete answer is accepted, even if reading its body is interrupted.
    session.openSession(sent.marker, true)
    let accepted = false
    try {
      const value = await read<T>(sent)
      if (options.stillWanted?.() !== false && session.isCurrentMarker(sent.marker)) {
        session.acceptSession(sent.marker)
        accepted = true
      }
      return value
    } finally {
      if (!accepted) await closeUnwanted(sent.marker)
    }
  })
}

async function closeUnwanted(marker: string): Promise<void> {
  try {
    await send('POST', 'logout', undefined, marker)
  } catch (error) {
    if (!(error instanceof PortalError && error.status === 401)) {
      if (session.isCurrentMarker(marker)) {
        session.requireExit(error instanceof PortalError ? error.code : 'UNKNOWN')
      }
      throw error
    }
  }
  if (session.isCurrentMarker(marker)) session.endSession()
}

export const portal = {
  askCode: (employee_number: string) =>
    session.exclusive(() => call<S['PortalCodeOut']>('POST', 'code', { employee_number })),
  checkCode: (body: S['PortalCheckIn']) => call<S['PortalCheckOut']>('POST', 'code/check', body),
  signIn: (body: S['PortalCheckIn'] & { id_digits?: string }, stillWanted?: () => boolean) =>
    changeSession<void>('sign-in', body, { stillWanted }),
  signInWithId: (body: S['PortalIdSignInIn'], stillWanted?: () => boolean) =>
    changeSession<S['PortalIdSignInOut']>('sign-in/id', body, {
      stillWanted,
      withoutSession: (value) => value.state !== 'open',
    }),
  unlockOptions: (credential_id: string) =>
    call<S['PortalKeyOptions']>('POST', 'unlock/options', { credential_id }),
  unlock: (credential: unknown, stillWanted?: () => boolean) =>
    changeSession<void>('unlock', { credential }, { stillWanted }),
  logout: () => {
    const opened = session.sessionMarker()
    return session.exclusive(async () => {
      await send('POST', 'logout', undefined, opened)
    })
  },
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
  photo: async (version: string) =>
    (await send('GET', `photo?v=${encodeURIComponent(version)}`)).res.blob(),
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
