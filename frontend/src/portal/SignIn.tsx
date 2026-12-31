import { useEffect, useRef, useState } from 'react'
import { Building2, Clock, Fingerprint } from 'lucide-react'

import { portal, PortalError } from './api'
import { FIELD, usePage, useSend, type SendState } from './page'
import { BigButton, Problem } from './parts'
import { phoneCanDoIt, rememberedPhone, setUpPhone, unlockWithPhone } from './phoneKey'
import { latinDigits } from './strings'

const digits = (value: string, most: number) => latinDigits(value).replace(/\D/g, '').slice(0, most)

// The employee number is an optional G or T prefix followed by 3 or 4 digits.
// Letters that are neither are kept visible instead of becoming a G number.
const COMPLETE_NUMBER = /^[GT]?\d{3,4}$/
const NUMBER_SO_FAR = /^[GT]?\d{0,4}$/
const numberInput = (value: string) => latinDigits(value).toUpperCase().replace(/\s+/g, '').slice(0, 6)

type Step = 'unlock' | 'number' | 'code' | 'id' | 'full_id' | 'office'
type Way = 'code' | 'id' | 'office'

const STEPS: readonly Step[] = ['unlock', 'number', 'code', 'id', 'full_id', 'office']
const WAY_STEP: Record<Way, Step> = { code: 'code', id: 'full_id', office: 'office' }
const SIGN_IN_STATE = 'gssgPortalSignIn'
const UNWIND_FALLBACK_MS = 500

type SignInMark = { session: string; step: Step; identity: number; depth: number }

function readMark(state: unknown): SignInMark | null {
  if (!state || typeof state !== 'object') return null
  const raw = (state as Record<string, unknown>)[SIGN_IN_STATE]
  if (!raw || typeof raw !== 'object') return null
  const { session, step, identity, depth } = raw as {
    session?: unknown
    step?: unknown
    identity?: unknown
    depth?: unknown
  }
  if (
    typeof session !== 'string' ||
    typeof identity !== 'number' ||
    typeof depth !== 'number' ||
    depth < 0 ||
    !STEPS.includes(step as Step)
  )
    return null
  return { session, step: step as Step, identity, depth }
}

function withMark(base: unknown, mark: SignInMark): Record<string, unknown> {
  const rest = base && typeof base === 'object' && !Array.isArray(base) ? (base as Record<string, unknown>) : {}
  return { ...rest, [SIGN_IN_STATE]: mark }
}

/** `onDone(true)`: signed in without the phone's own key, so the page may offer to set it up. */
export function SignIn({ reason, onDone }: { reason: string | null; onDone: (offerPhone: boolean) => void }) {
  const [session] = useState(() => crypto.randomUUID())
  const [step, setStep] = useState<Step>(() => (rememberedPhone() ? 'unlock' : 'number'))
  const stepRef = useRef(step)
  const [generation, setGeneration] = useState(0)
  const nav = useRef(0)
  const identity = useRef(0)
  const depth = useRef(0)
  const codeRef = useRef('')
  const idRef = useRef('')
  const finishing = useRef<boolean | null>(null)
  const finished = useRef(false)
  const unwindTimer = useRef<number | null>(null)
  const finalizeRef = useRef<(offer: boolean) => void>(() => undefined)
  const live = useRef(true)
  const [told, setTold] = useState(reason)
  const [number, setNumber] = useState('')
  const [code, setCode] = useState('')
  const [idDigits, setIdDigits] = useState('')
  const [fullId, setFullId] = useState('')
  const fullIdSend = useSend(number)
  const [fullOffice, setFullOffice] = useState<{ match: string } | { declined: string } | null>(null)
  const [wait, setWait] = useState(0)

  useEffect(() => {
    if (wait <= 0) return
    const timer = window.setTimeout(() => setWait(wait - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [wait])

  useEffect(() => {
    live.current = true
    window.history.replaceState(
      withMark(window.history.state, { session, step: stepRef.current, identity: identity.current, depth: 0 }),
      '',
    )
    const onPop = (event: PopStateEvent) => {
      const mark = readMark(event.state)
      const ours = mark !== null && mark.session === session
      depth.current = ours ? mark.depth : 0
      if (finishing.current !== null) {
        finalizeRef.current(finishing.current)
        return
      }
      if (!ours) {
        if (live.current) {
          window.history.replaceState(
            withMark(window.history.state, { session, step: stepRef.current, identity: identity.current, depth: 0 }),
            '',
          )
        }
        return
      }
      if (finished.current || mark.identity !== identity.current) return
      let next = mark.step
      if (next === 'id' && codeRef.current.length !== 6) next = 'code'
      if (next !== mark.step) {
        window.history.replaceState(withMark(window.history.state, { ...mark, step: next }), '')
      }
      if (next === stepRef.current) return
      stepRef.current = next
      nav.current += 1
      setGeneration(nav.current)
      setStep(next)
    }
    window.addEventListener('popstate', onPop)
    return () => {
      live.current = false
      if (unwindTimer.current !== null) {
        window.clearTimeout(unwindTimer.current)
        unwindTimer.current = null
      }
      window.removeEventListener('popstate', onPop)
    }
  }, [session])

  const current = () => live.current && !finished.current && generation === nav.current
  // A Back that keeps the same employee still wants this sign-in; another
  // employee or leaving the page does not.
  const stillWanted = () => live.current && !finished.current && generation >= identity.current

  function move(next: Step) {
    if (next === stepRef.current) return
    stepRef.current = next
    depth.current += 1
    nav.current += 1
    setGeneration(nav.current)
    setStep(next)
    window.history.pushState(
      { [SIGN_IN_STATE]: { session, step: next, identity: identity.current, depth: depth.current } },
      '',
    )
  }

  function updateCode(value: string) {
    codeRef.current = value
    setCode(value)
  }

  function updateId(value: string) {
    idRef.current = value
    setIdDigits(value)
  }

  function codeFailed(submitted: string, code: string) {
    if (code === 'PORTAL_CODE_WRONG' && current() && codeRef.current === submitted) updateCode('')
  }

  function idFailed(submitted: string, code: string) {
    if (code === 'PORTAL_ID_WRONG' && current() && idRef.current === submitted) updateId('')
  }

  function changeNumber(value: string) {
    if (value === number) return
    setNumber(value)
    updateCode('')
    updateId('')
    setFullId('')
    setFullOffice(null)
    setWait(0)
    nav.current += 1
    identity.current = nav.current
    setGeneration(nav.current)
    window.history.replaceState(
      withMark(window.history.state, {
        session,
        step: stepRef.current,
        identity: identity.current,
        depth: depth.current,
      }),
      '',
    )
  }

  function finalize(offer: boolean) {
    if (!live.current || finished.current) return
    finished.current = true
    finishing.current = null
    if (unwindTimer.current !== null) {
      window.clearTimeout(unwindTimer.current)
      unwindTimer.current = null
    }
    const href = window.location.href
    const cut = href.indexOf('#')
    const destination = cut === -1 || cut === href.length - 1 ? '' : href.slice(cut)
    const base = cut === -1 ? href : href.slice(0, cut)
    if (destination) {
      window.history.replaceState(null, '', base)
      window.history.pushState({ portal: true }, '', `${base}${destination}`)
    } else {
      window.history.replaceState(null, '', base)
    }
    onDone(offer)
  }

  useEffect(() => {
    finalizeRef.current = finalize
  })

  function finish(offer: boolean) {
    // Back can change the step after a code was consumed. Only a change of
    // employee invalidates a successful sign-in for that number.
    if (!stillWanted() || finishing.current !== null) return
    nav.current += 1
    if (depth.current <= 0) {
      finalize(offer)
      return
    }
    finishing.current = offer
    unwindTimer.current = window.setTimeout(() => {
      if (finishing.current !== null) finalize(finishing.current)
    }, UNWIND_FALLBACK_MS)
    window.history.go(-depth.current)
  }

  function route(way: Way, seconds: number) {
    setTold(null)
    updateCode('')
    updateId('')
    // Only an outstanding approval needs its original digits for Check now.
    // After a refusal Next starts a fresh attempt, even for the same number.
    if (way !== 'id' || (!fullIdSend.busy && !(fullOffice && 'match' in fullOffice))) {
      setFullId('')
      setFullOffice(null)
    }
    setWait(seconds)
    move(WAY_STEP[way])
  }

  if (step === 'unlock')
    return (
      <Unlock
        told={told}
        current={current}
        onDone={() => {
          if (current()) finish(false)
        }}
        onOther={(why) => {
          if (!current()) return
          setTold(why)
          move('number')
        }}
      />
    )
  if (step === 'number')
    return (
      <AskNumber
        told={told}
        number={number}
        setNumber={changeNumber}
        onWay={(way, seconds) => {
          if (!current()) return
          route(way, seconds)
        }}
      />
    )
  if (step === 'office')
    return (
      <VisitOffice
        number={number}
        onChangeNumber={() => {
          if (current()) move('number')
        }}
      />
    )
  if (step === 'full_id')
    return (
      <AskFullId
        number={number}
        id={fullId}
        setId={setFullId}
        send={fullIdSend}
        office={fullOffice}
        stillWanted={stillWanted}
        setOffice={(value) => {
          if (stillWanted()) setFullOffice(value)
        }}
        onDone={() => finish(true)}
        onChangeNumber={() => {
          if (current()) move('number')
        }}
      />
    )
  if (step === 'code')
    return (
      <AskCode
        told={told}
        number={number}
        code={code}
        setCode={updateCode}
        wait={wait}
        onSent={(way, seconds) => {
          if (!current()) return
          if (way === 'code') {
            setTold(null)
            updateCode('')
            setWait(seconds)
          } else route(way, seconds)
        }}
        onChangeNumber={() => {
          if (current()) move('number')
        }}
        onRight={(submitted) => {
          if (!current()) return
          setTold(null)
          updateCode(submitted)
          move('id')
        }}
        onFailed={codeFailed}
        current={current}
        stillWanted={stillWanted}
        onDone={() => finish(true)}
      />
    )
  return (
    <AskId
      number={number}
      code={code}
      id={idDigits}
      setId={updateId}
      stillWanted={stillWanted}
      onFailed={idFailed}
      onDone={() => finish(true)}
      onCodeGone={() => {
        if (!current()) return
        updateCode('')
        setTold('PORTAL_CODE_WRONG')
        move('code')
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

function Unlock({ told, current, onDone, onOther }: {
  told: string | null
  current: () => boolean
  onDone: () => void
  onOther: (why: string | null) => void
}) {
  const { s } = usePage()
  const { busy, problem, run } = useSend()
  const open = () =>
    void run(async () => {
      try {
        if (await unlockWithPhone(rememberedPhone() ?? '', current)) onDone()
      } catch (error) {
        if (error instanceof PortalError && error.code === 'PORTAL_PHONE_UNKNOWN') onOther(error.code)
        else throw error
      }
    })
  return (
    <div className="space-y-5">
      <Heading title={s.unlockTitle} body={s.unlockBody} />
      <Fingerprint className="mx-auto size-28 text-primary-text" strokeWidth={1.2} aria-hidden />
      <Problem code={problem ?? told} />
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
  const invalid = number !== '' && !NUMBER_SO_FAR.test(number)
  const complete = COMPLETE_NUMBER.test(number)
  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault()
        if (!complete || busy) return
        void run(async () => {
          const next = await portal.askCode(number)
          onWay(next.way, next.resend_after_seconds)
        })
      }}
    >
      <Heading title={s.welcome} body={s.welcomeBody} />
      <Problem code={problem ?? (invalid ? 'PORTAL_FIELD' : told)} />
      <div>
        <label htmlFor="number" className="block text-[1.1em] font-semibold">{s.numberLabel}</label>
        <p id="number-hint" className="text-muted-foreground">{s.numberHint}</p>
        <input
          id="number"
          aria-describedby="number-hint"
          aria-invalid={invalid || undefined}
          inputMode="text"
          autoCapitalize="characters"
          autoComplete="username"
          dir="ltr"
          value={number}
          onChange={(event) => setNumber(numberInput(event.target.value))}
          className={`${FIELD} mt-2 text-center text-[1.6em] font-bold tracking-widest`}
        />
      </div>
      <BigButton type="submit" busy={busy} disabled={!complete}>{s.next}</BigButton>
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
  id,
  setId,
  office,
  send,
  stillWanted,
  setOffice,
  onDone,
  onChangeNumber,
}: {
  number: string
  id: string
  setId: (value: string) => void
  office: { match: string } | { declined: string } | null
  send: SendState
  stillWanted: () => boolean
  setOffice: (value: { match: string } | { declined: string } | null) => void
  onDone: () => void
  onChangeNumber: () => void
}) {
  const { s } = usePage()
  const { busy, problem, run } = send
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  const ask = () =>
    void run(async () => {
      const answer = await portal.signInWithId({ employee_number: number, emirates_id: id }, stillWanted)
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
          disabled={busy}
          value={shown}
          onChange={(event) => {
            if (!busy) setId(digits(event.target.value, 15))
          }}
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
  onFailed,
  onDone,
  current,
  stillWanted,
}: {
  current: () => boolean
  stillWanted: () => boolean
  told: string | null
  number: string
  code: string
  setCode: (value: string) => void
  wait: number
  onSent: (way: Way, seconds: number) => void
  onChangeNumber: () => void
  /** The Emirates ID digits are needed too. */
  onRight: (submitted: string) => void
  onFailed: (submitted: string, code: string) => void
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
        const submitted = code
        void run(async () => {
          try {
            const body = { employee_number: number, code: submitted }
            if ((await portal.checkCode(body)).needs_id) return onRight(submitted)
            if (!current()) return
            await portal.signIn(body, stillWanted)
            onDone()
          } catch (error) {
            onFailed(submitted, error instanceof PortalError ? error.code : 'UNKNOWN')
            throw error
          }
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
            onClick={() =>
              void run(async () => {
                const next = await portal.askCode(number)
                onSent(next.way, next.resend_after_seconds)
              })
            }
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
  id,
  setId,
  stillWanted,
  onFailed,
  onDone,
  onCodeGone,
}: {
  number: string
  code: string
  id: string
  setId: (value: string) => void
  stillWanted: () => boolean
  onFailed: (submitted: string, code: string) => void
  onDone: () => void
  onCodeGone: () => void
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
        if (id.length !== 4 || busy) return
        const submitted = id
        void run(async () => {
          try {
            await portal.signIn({ employee_number: number, code, id_digits: submitted }, stillWanted)
            onDone()
          } catch (error) {
            onFailed(submitted, error instanceof PortalError ? error.code : 'UNKNOWN')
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
