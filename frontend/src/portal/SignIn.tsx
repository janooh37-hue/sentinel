import { useEffect, useRef, useState } from 'react'
import { Building2, Clock, Fingerprint } from 'lucide-react'

import { portal, PortalError } from './api'
import { FIELD, usePage, useSend } from './page'
import { BigButton, Problem } from './parts'
import { phoneCanDoIt, rememberedPhone, setUpPhone, unlockWithPhone } from './phoneKey'
import { latinDigits } from './strings'

const digits = (value: string, most: number) => latinDigits(value).replace(/\D/g, '').slice(0, most)

type Step = 'unlock' | 'number' | 'code' | 'id' | 'full_id' | 'office'

/** `onDone(true)`: signed in without the phone's own key, so the page may offer to set it up. */
export function SignIn({ reason, onDone }: { reason: string | null; onDone: (offerPhone: boolean) => void }) {
  const [step, setStep] = useState<Step>(() => (rememberedPhone() ? 'unlock' : 'number'))
  const [told, setTold] = useState(reason)
  const [number, setNumber] = useState('')
  const [code, setCode] = useState('')
  const [wait, setWait] = useState(0)

  useEffect(() => {
    if (wait <= 0) return
    const timer = window.setTimeout(() => setWait(wait - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [wait])

  if (step === 'unlock')
    return (
      <Unlock
        onDone={() => onDone(false)}
        onOther={(why) => {
          setTold(why)
          setStep('number')
        }}
      />
    )
  if (step === 'number')
    return (
      <AskNumber
        told={told}
        number={number}
        setNumber={setNumber}
        onWay={(way, seconds) => {
          setTold(null)
          setCode('')
          setWait(seconds)
          setStep(way === 'id' ? 'full_id' : way)
        }}
      />
    )
  if (step === 'office') return <VisitOffice number={number} onChangeNumber={() => setStep('number')} />
  if (step === 'full_id')
    return <AskFullId number={number} onDone={() => onDone(true)} onChangeNumber={() => setStep('number')} />
  if (step === 'code')
    return (
      <AskCode
        told={told}
        number={number}
        code={code}
        setCode={setCode}
        wait={wait}
        onSent={setWait}
        onChangeNumber={() => setStep('number')}
        onRight={() => {
          setTold(null)
          setStep('id')
        }}
        onDone={() => onDone(true)}
      />
    )
  return (
    <AskId
      number={number}
      code={code}
      onDone={() => onDone(true)}
      onCodeGone={() => {
        setCode('')
        setTold('PORTAL_CODE_WRONG')
        setStep('code')
      }}
    />
  )
}

function Heading({ title, body }: { title: string; body: string }) {
  return (
    <div>
      <h1 className="text-[1.6em] font-bold leading-tight">{title}</h1>
      <p className="mt-1">{body}</p>
    </div>
  )
}

function Unlock({ onDone, onOther }: { onDone: () => void; onOther: (why: string | null) => void }) {
  const { s } = usePage()
  const { busy, problem, run } = useSend()
  const open = () =>
    void run(async () => {
      try {
        if (await unlockWithPhone(rememberedPhone() ?? '')) onDone()
      } catch (error) {
        if (error instanceof PortalError && error.code === 'PORTAL_PHONE_UNKNOWN') onOther(error.code)
        else throw error
      }
    })
  return (
    <div className="space-y-5">
      <Heading title={s.unlockTitle} body={s.unlockBody} />
      <Fingerprint className="mx-auto size-28 text-primary-text" strokeWidth={1.2} aria-hidden />
      <Problem code={problem} />
      <BigButton busy={busy} onClick={open}>{s.open}</BigButton>
      <BigButton quiet disabled={busy} onClick={() => onOther(null)}>{s.unlockOther}</BigButton>
    </div>
  )
}

function AskNumber({
  told,
  number,
  setNumber,
  onWay,
}: {
  told: string | null
  number: string
  setNumber: (value: string) => void
  onWay: (way: 'code' | 'id' | 'office', seconds: number) => void
}) {
  const { s } = usePage()
  const { busy, problem, run } = useSend()
  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault()
        if (!number || busy) return
        void run(async () => {
          const next = await portal.askCode(number)
          onWay(next.way, next.resend_after_seconds)
        })
      }}
    >
      <Heading title={s.welcome} body={s.welcomeBody} />
      <Problem code={problem ?? told} />
      <div>
        <label htmlFor="number" className="block text-[1.1em] font-semibold">{s.numberLabel}</label>
        <p id="number-hint" className="text-muted-foreground">{s.numberHint}</p>
        <input
          id="number"
          aria-describedby="number-hint"
          inputMode="numeric"
          autoComplete="username"
          dir="ltr"
          value={number}
          onChange={(event) => setNumber(digits(event.target.value, 6))}
          className={`${FIELD} mt-2 text-center text-[1.6em] font-bold tracking-widest`}
        />
      </div>
      <BigButton type="submit" busy={busy} disabled={!number}>{s.next}</BigButton>
    </form>
  )
}

/** Neither a mobile nor an Emirates ID number is on file, or the number is wrong. */
function VisitOffice({ number, onChangeNumber }: { number: string; onChangeNumber: () => void }) {
  const { s } = usePage()
  return (
    <div className="space-y-5" role="status">
      <Building2 className="mx-auto size-24 text-primary-text" strokeWidth={1.2} aria-hidden />
      <Heading title={s.officeTitle} body={s.officeBody} />
      <p className="rounded-2xl border-2 border-border bg-surface p-4 font-semibold">{s.officeBring}</p>
      <p>
        {s.numberLabel}: <bdi className="font-bold">{number}</bdi>
      </p>
      <BigButton quiet onClick={onChangeNumber}>{s.changeNumber}</BigButton>
    </div>
  )
}

/** For a person no code can reach: the whole number on the card. */
function AskFullId({
  number,
  onDone,
  onChangeNumber,
}: {
  number: string
  onDone: () => void
  onChangeNumber: () => void
}) {
  const { s } = usePage()
  const { busy, problem, run } = useSend()
  const [id, setId] = useState('')
  const [office, setOffice] = useState<{ match: string } | { declined: string } | null>(null)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  const ask = () =>
    void run(async () => {
      const answer = await portal.signInWithId({ employee_number: number, emirates_id: id })
      if (answer.state === 'open') onDone()
      else if (answer.state === 'waiting') setOffice({ match: answer.match ?? '' })
      else setOffice({ declined: answer.decline_reason ?? '' })
    })
  if (office && 'match' in office)
    return (
      <div className="space-y-5">
        <Clock className="mx-auto size-24 text-primary-text" strokeWidth={1.2} aria-hidden />
        <Heading title={s.waitTitle} body={s.waitBody} />
        <div className="rounded-2xl border-2 border-border bg-surface p-4 text-center">
          <p>{s.waitNumber}</p>
          <p dir="ltr" className="text-[2.4em] font-bold tracking-[0.2em]">{office.match}</p>
        </div>
        <p className="text-muted-foreground">{s.waitLater}</p>
        <Problem code={problem} />
        <BigButton busy={busy} onClick={ask}>{s.waitCheck}</BigButton>
      </div>
    )
  if (office)
    return (
      <div className="space-y-5" role="status">
        <Building2 className="mx-auto size-24 text-primary-text" strokeWidth={1.2} aria-hidden />
        <Heading title={s.phoneRefused} body={s.phoneRefusedBody} />
        <p className="rounded-2xl border-2 border-border bg-surface p-4">
          <span className="font-semibold">{s.reason}</span> <span dir="auto">{office.declined}</span>
        </p>
        <BigButton quiet onClick={onChangeNumber}>{s.back}</BigButton>
      </div>
    )
  // Grouped the way it is printed, so it can be compared with the card.
  const shown = [id.slice(0, 3), id.slice(3, 7), id.slice(7, 14), id.slice(14)].filter(Boolean).join('-')
  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault()
        if (id.length === 15 && !busy) ask()
      }}
    >
      <Heading title={s.fullIdTitle} body={s.fullIdBody} />
      <Problem code={problem} />
      <div>
        <label htmlFor="full-id" className="block text-[1.1em] font-semibold">{s.fullIdLabel}</label>
        <input
          ref={input}
          id="full-id"
          inputMode="numeric"
          autoComplete="off"
          dir="ltr"
          placeholder="784-XXXX-XXXXXXX-X"
          value={shown}
          onChange={(event) => setId(digits(event.target.value, 15))}
          className={`${FIELD} mt-2 text-center text-[1.3em] font-bold`}
        />
      </div>
      <BigButton type="submit" busy={busy} disabled={id.length !== 15}>{s.next}</BigButton>
      <div className="space-y-3 border-t-2 border-border pt-5">
        <p>
          {s.numberLabel}: <bdi className="font-bold">{number}</bdi>
        </p>
        <BigButton quiet disabled={busy} onClick={onChangeNumber}>{s.changeNumber}</BigButton>
      </div>
    </form>
  )
}

function AskCode({
  told,
  number,
  code,
  setCode,
  wait,
  onSent,
  onChangeNumber,
  onRight,
  onDone,
}: {
  told: string | null
  number: string
  code: string
  setCode: (value: string) => void
  wait: number
  onSent: (seconds: number) => void
  onChangeNumber: () => void
  /** The Emirates ID digits are needed too. */
  onRight: () => void
  onDone: () => void
}) {
  const { s } = usePage()
  const { busy, problem, run } = useSend()
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault()
        if (code.length !== 6 || busy) return
        void run(async () => {
          const body = { employee_number: number, code }
          if ((await portal.checkCode(body)).needs_id) return onRight()
          await portal.signIn(body)
          onDone()
        }).then((ok) => {
          if (!ok) setCode('')
        })
      }}
    >
      <Heading title={s.codeTitle} body={s.codeBody} />
      <Problem code={problem ?? told} />
      <div>
        <label htmlFor="code" className="block text-[1.1em] font-semibold">{s.codeLabel}</label>
        <input
          ref={input}
          id="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          dir="ltr"
          value={code}
          onChange={(event) => setCode(digits(event.target.value, 6))}
          className={`${FIELD} mt-2 text-center text-[1.9em] font-bold tracking-[0.35em]`}
        />
        <p className="mt-2 text-muted-foreground">{s.secret}</p>
      </div>
      <BigButton type="submit" busy={busy} disabled={code.length !== 6}>{s.next}</BigButton>
      <div className="space-y-3 border-t-2 border-border pt-5">
        <p>
          {s.numberLabel}: <bdi className="font-bold">{number}</bdi>
        </p>
        <p className="text-muted-foreground">{s.noCode}</p>
        {wait > 0 ? (
          <p className="text-muted-foreground">{s.againIn(wait)}</p>
        ) : (
          <BigButton
            quiet
            disabled={busy}
            onClick={() => void run(async () => onSent((await portal.askCode(number)).resend_after_seconds))}
          >
            {s.again}
          </BigButton>
        )}
        <BigButton quiet disabled={busy} onClick={onChangeNumber}>{s.changeNumber}</BigButton>
      </div>
    </form>
  )
}

function AskId({
  number,
  code,
  onDone,
  onCodeGone,
}: {
  number: string
  code: string
  onDone: () => void
  onCodeGone: () => void
}) {
  const { s } = usePage()
  const { busy, problem, run } = useSend()
  const [id, setId] = useState('')
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault()
        if (id.length !== 4 || busy) return
        void run(async () => {
          try {
            await portal.signIn({ employee_number: number, code, id_digits: id })
            onDone()
          } catch (error) {
            setId('')
            // Too old, or too many tries: only a new code helps.
            if (error instanceof PortalError && error.code === 'PORTAL_CODE_WRONG') onCodeGone()
            else throw error
          }
        })
      }}
    >
      <Heading title={s.idTitle} body={s.idBody} />
      {/* The number as it is printed on the card, with the digits to copy marked. */}
      <p
        dir="ltr"
        role="img"
        aria-label={`${s.idExample}: 784-XXXX-XXXX[XXX-X]`}
        className="rounded-2xl border-2 border-border bg-surface py-6 text-center font-mono text-[1.25em] tracking-wide text-muted-foreground"
      >
        784-••••-••••
        <span className="rounded-lg border-2 border-primary bg-primary-soft px-1.5 py-1 font-bold text-primary-on-soft">
          •••-•
        </span>
      </p>
      <Problem code={problem} />
      <div>
        <label htmlFor="id-digits" className="block text-[1.1em] font-semibold">{s.idLabel}</label>
        <input
          ref={input}
          id="id-digits"
          inputMode="numeric"
          autoComplete="off"
          dir="ltr"
          value={id}
          onChange={(event) => setId(digits(event.target.value, 4))}
          className={`${FIELD} mt-2 text-center text-[1.9em] font-bold tracking-[0.35em]`}
        />
      </div>
      <BigButton type="submit" busy={busy} disabled={id.length !== 4}>{s.open}</BigButton>
    </form>
  )
}

/** Asked once after a sign-in with a code, and only on a phone that can do it. */
export function OfferPhone({ onDone }: { onDone: () => void }) {
  const { s } = usePage()
  const { busy, problem, run } = useSend()
  const [can, setCan] = useState<boolean | null>(null)
  useEffect(() => {
    void phoneCanDoIt().then(setCan)
  }, [])
  useEffect(() => {
    if (can === false) onDone()
  }, [can, onDone])
  if (!can) return null
  return (
    <div className="space-y-5">
      <Heading title={s.easyTitle} body={s.easyBody} />
      <Fingerprint className="mx-auto size-24 text-primary-text" strokeWidth={1.2} aria-hidden />
      <p>{s.easyPrivate}</p>
      <p className="font-semibold">{s.easyShared}</p>
      <Problem code={problem} />
      <BigButton
        busy={busy}
        onClick={() =>
          void run(async () => {
            if (await setUpPhone()) onDone()
          })
        }
      >
        {s.easyYes}
      </BigButton>
      <BigButton quiet disabled={busy} onClick={onDone}>{s.easyNo}</BigButton>
    </div>
  )
}
