import { useState } from 'react'
import { bidi } from '@/lib/bidi'

import { portal, type Me, type MyRequest } from './api'
import { usePage, useLoad, useSend } from './page'
import { BigButton, Loaded, Problem, Rows, Screen } from './parts'
import { forgetPhone, rememberedPhone } from './phoneKey'
import { isCurrentMarker, sessionMarker } from './session'
import { formatDate, organizationDate, type Strings } from './strings'

const TONE: Record<string, string> = {
  good: 'bg-success-soft text-success',
  wait: 'bg-warning-soft text-warning',
  bad: 'bg-accent-soft text-destructive-text',
}
function Pill({ tone, children }: { tone: string; children: string }) {
  return <span className={`shrink-0 rounded-lg px-2.5 py-1 text-[0.85em] font-semibold ${TONE[tone]}`}>{children}</span>
}

export function Leaves() {
  const { s, lang } = usePage()
  const from = useLoad(portal.leaves, 'leaves')
  return (
    <Screen title={s.myLeave}>
      <Loaded from={from}>
        {(rows) =>
          rows.length === 0 ? (
            <p>{s.noLeave}</p>
          ) : (
            <Rows>
              {rows.map((row, index) => (
                <li key={index} className="flex items-start justify-between gap-3 p-4">
                  <span>
                    <span className="block font-semibold">{lang === 'ar' ? row.type_ar : row.type_en}</span>
                    <span className="block">{formatDate(row.start_date, lang)}</span>
                    {row.end_date !== row.start_date && <span className="block">{formatDate(row.end_date, lang)}</span>}
                    <span className="text-muted-foreground">{s.days(row.days)}</span>
                  </span>
                  <Pill tone={row.status === 'Pending' ? 'wait' : row.status === 'Rejected' || row.status === 'Cancelled' ? 'bad' : 'good'}>
                    {s.leaveStatus[row.status] ?? row.status}
                  </Pill>
                </li>
              ))}
            </Rows>
          )
        }
      </Loaded>
    </Screen>
  )
}

export function Violations() {
  const { s, lang } = usePage()
  const from = useLoad(portal.violations, 'violations')
  return (
    <Screen title={s.myViolations}>
      <Loaded from={from}>
        {(rows) =>
          rows.length === 0 ? (
            <p>{s.noViolations}</p>
          ) : (
            <>
              <Rows>
                {rows.map((row, index) => (
                  <li key={index} className="p-4">
                    <span className="block font-semibold">{lang === 'ar' ? row.type_ar : row.type_en}</span>
                    <span className="block">{formatDate(row.date, lang)}</span>
                    <span className="text-muted-foreground">
                      {row.deduction_days > 0 ? s.deduction(row.deduction_days) : s.noDeduction}
                    </span>
                  </li>
                ))}
              </Rows>
              <p className="text-muted-foreground">{s.violationNote}</p>
            </>
          )
        }
      </Loaded>
    </Screen>
  )
}

function monthOf(back: number): string {
  const day = new Date(organizationDate())
  day.setUTCMonth(day.getUTCMonth() - back, 1)
  return day.toISOString().slice(0, 7)
}

export function Attendance() {
  const { s, lang } = usePage()
  const [back, setBack] = useState(0)
  const month = monthOf(back)
  const from = useLoad(() => portal.attendance(month), month)
  return (
    <Screen title={s.myAttendance}>
      <p className="text-center text-[1.2em] font-bold" aria-live="polite">
        {new Intl.DateTimeFormat(lang === 'ar' ? 'ar-AE' : 'en-GB', {
          month: 'long',
          year: 'numeric',
          numberingSystem: 'latn',
          calendar: 'gregory',
        }).format(new Date(`${month}-15T12:00:00`))}
      </p>
      <div className="grid grid-cols-2 gap-3">
        <BigButton quiet disabled={back >= 6} onClick={() => setBack(back + 1)}>{s.previousMonth}</BigButton>
        <BigButton quiet disabled={back === 0} onClick={() => setBack(back - 1)}>{s.nextMonth}</BigButton>
      </div>
      <Loaded from={from}>
        {(data) =>
          !data.linked ? (
            <p>{s.notLinked}</p>
          ) : data.days.length === 0 ? (
            <p>{s.noAttendance}</p>
          ) : (
            <>
              <Rows>
                {data.days.map((day) => (
                  <li key={day.date} className="p-4">
                    <span className="block font-semibold">{formatDate(day.date, lang, false)}</span>
                    <span className="flex flex-wrap gap-x-6">
                      <span>{s.came} <bdi className="font-bold tabular-nums">{day.first_seen}</bdi></span>
                      {day.last_seen ? (
                        <span>{s.left} <bdi className="font-bold tabular-nums">{day.last_seen}</bdi></span>
                      ) : (
                        <span className="text-warning">{s.oneScan}</span>
                      )}
                    </span>
                  </li>
                ))}
              </Rows>
              <p className="text-muted-foreground">{s.attendanceNote}</p>
            </>
          )
        }
      </Loaded>
    </Screen>
  )
}

function describe(row: MyRequest, s: Strings, comma: string, date: (iso: string) => string): string {
  const d = row.details as Record<string, string | null | undefined>
  if (row.kind === 'leave') return `${date(d['start_date'] ?? '')} – ${date(d['end_date'] ?? '')}`
  if (row.kind === 'letter') return (s.options.letter_type as Record<string, string>)[d['letter_type'] ?? ''] ?? ''
  if (row.kind === 'salary_transfer') return `${bidi(d['bank_name'] ?? '')}${comma}${s.endsWith(d['iban'] ?? '')}`
  if (row.kind === 'back_to_work') return date(d['resumption_date'] ?? '')
  if (row.kind === 'sign_in') return d['device'] ?? ''
  if (row.kind === 'profile') {
    const field = d['field'] ?? ''
    if (field === 'photo') return s.myPhoto
    if (field === 'uae_id' || field === 'passport') return `${s.docs[field]}${comma}${s.expires(date(d['expiry_date'] ?? ''))}`
    return `${s.details.mobile}${comma}${s.endsWith(d['value'] ?? '')}`
  }
  const reason = d['leave_reason'] ?? d['reason']
  return reason ? bidi(reason) : d['requested_amount'] ?? d['loan_amount'] ?? ''
}

/** The form to send a refused request again. */
function againPath(row: MyRequest): string {
  if (row.kind !== 'profile') return `ask/${row.kind}`
  const field = String(row.details?.['field'] ?? '')
  return field === 'mobile' || field === 'photo' ? field : `document/${field}`
}

export function Requests() {
  const { s, lang, go } = usePage()
  const from = useLoad(portal.requests, 'requests')
  return (
    <Screen title={s.myRequests}>
      <Loaded from={from}>
        {(rows) =>
          rows.length === 0 ? (
            <p>{s.noRequests}</p>
          ) : (
            <Rows>
              {rows.map((row) => (
                <li key={row.id} className="space-y-1 p-4">
                  <span className="flex items-start justify-between gap-3">
                    <span className="font-semibold">{s.services[row.kind] ?? s.changeDetails}</span>
                    <Pill tone={row.status === 'pending' ? 'wait' : row.status === 'accepted' ? 'good' : 'bad'}>
                      {s.requestStatus[row.status]}
                    </Pill>
                  </span>
                  <span className="block">{describe(row, s, lang === 'ar' ? '، ' : ', ', (iso) => formatDate(iso, lang))}</span>
                  {typeof row.details?.['message'] === 'string' && (
                    <span className="block [overflow-wrap:anywhere]" dir="auto">{row.details['message']}</span>
                  )}
                  {row.decline_reason && (
                    <span className="block rounded-xl bg-surface-tinted p-3">
                      <span className="font-semibold">{s.reason}</span> <span dir="auto">{row.decline_reason}</span>
                    </span>
                  )}
                  {row.status === 'declined' && row.kind !== 'sign_in' && (
                    <button
                      type="button"
                      onClick={() => go(againPath(row))}
                      className="mt-2 min-h-[3rem] rounded-xl border-2 border-border-strong px-4 font-semibold focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring"
                    >
                      {s.sendAgain}
                    </button>
                  )}
                </li>
              ))}
            </Rows>
          )
        }
      </Loaded>
    </Screen>
  )
}

export function Details({ me }: { me: Me }) {
  const { s, lang, go, signedOut } = usePage()
  const phones = useLoad(portal.phones, 'phones')
  const { busy, problem, run } = useSend()
  const plain: [string, string | null | undefined][] = [
    [s.details.number, me.employee_id],
    [s.details.position, (lang === 'ar' && me.position_ar) || me.position_en],
    [s.details.department, me.department],
    [s.details.joined, me.joined && formatDate(me.joined, lang)],
  ]
  const editable: [string, string, string | null, string][] = [
    ['photo', s.myPhoto, me.photo_version ? s.onFile : null, 'photo'],
    ['mobile', s.details.mobile, me.mobile_hint ? s.endsWith(me.mobile_hint) : null, 'mobile'],
    ['iban', s.details.iban, me.iban_hint ? s.endsWith(me.iban_hint) : null, 'ask/salary_transfer'],
    ...me.documents.map((d): [string, string, string | null, string] => [
      d.doc_type,
      s.docs[d.doc_type],
      [d.number_hint && s.endsWith(d.number_hint), d.expiry_date && s.expires(formatDate(d.expiry_date, lang))]
        .filter(Boolean)
        .join(lang === 'ar' ? '، ' : ', ') || (d.on_file ? s.onFile : null),
      `document/${d.doc_type}`,
    ]),
  ]
  return (
    <Screen title={(lang === 'ar' && me.name_ar) || me.name_en}>
      <Rows>
        {plain.map(([label, value]) => (
          <li key={label} className="p-4">
            <span className="block text-muted-foreground">{label}</span>
            <bdi className="font-semibold">{value || s.missing}</bdi>
          </li>
        ))}
      </Rows>
      <Rows>
        {editable.map(([key, label, value, to]) => (
          <li key={key} className="flex items-center justify-between gap-3 p-4">
            <span>
              <span className="block text-muted-foreground">{label}</span>
              <span className={value ? 'font-semibold' : 'font-semibold text-warning'}>{value ?? s.missing}</span>
            </span>
            {me.pending_fields.includes(key) ? (
              <Pill tone="wait">{s.withOffice}</Pill>
            ) : (
              <button
                type="button"
                onClick={() => go(to)}
                aria-label={`${s.change}: ${label}`}
                className="min-h-[3rem] shrink-0 rounded-xl border-2 border-border-strong px-4 font-semibold focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring"
              >
                {s.change}
              </button>
            )}
          </li>
        ))}
      </Rows>
      <h2 className="pt-2 text-[1.1em] font-bold">{s.phones}</h2>
      <Problem code={problem} />
      <Loaded from={phones}>
        {(rows) =>
          rows.length === 0 ? (
            <p>{s.noPhones}</p>
          ) : (
            <Rows>
              <li className="p-4 text-sm text-muted-foreground">{s.removePhoneWarning}</li>
              {rows.map((row) => (
                <li key={row.id} className="flex items-center justify-between gap-3 p-4">
                  <span>
                    <bdi className="block font-semibold">{row.label}</bdi>
                    <span className="text-muted-foreground">
                      {row.current ? s.thisPhone : s.since(formatDate(row.created_at, lang))}
                    </span>
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      const mark = sessionMarker()
                      const saved = rememberedPhone()
                      void run(() => portal.removePhone(row.id)).then((ok) => {
                        if (!ok || !isCurrentMarker(mark)) return
                        if (row.current) {
                          forgetPhone(saved)
                          signedOut()
                        } else phones.reload()
                      })
                    }}
                    aria-label={`${s.removePhone}: ${row.label}`}
                    className="min-h-[3rem] rounded-xl border-2 border-border-strong px-4 font-semibold focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring"
                  >
                    {s.removePhone}
                  </button>
                </li>
              ))}
            </Rows>
          )
        }
      </Loaded>
    </Screen>
  )
}
