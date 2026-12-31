/**
 * The employee's own page. Made for people who rarely use a phone for this:
 * one question on a screen, large targets, words beside every icon, and the
 * phone's own back button works everywhere.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  CalendarDays,
  CalendarPlus,
  CheckCircle2,
  Clock,
  FileText,
  Languages,
  LayoutGrid,
  LogOut,
  Send,
  ShieldAlert,
  Square,
  UserRound,
  Volume2,
  ZoomIn,
  ZoomOut,
  type LucideIcon,
} from 'lucide-react'

import { portal, PortalError, type Me } from './api'
import { AskService, ChangeMobile, ChangePhoto, RequestDrafts, SendDocument, Sent, Services } from './Ask'
import { Attendance, Details, Leaves, Requests, Violations } from './See'
import { OfferPhone, SignIn } from './SignIn'
import { Page, usePage, useLoad } from './page'
import { BigButton, CurrentPhoto, Loaded, Problem } from './parts'
import { STRINGS, formatDate, formatMoment, type Lang } from './strings'

const SOON_DAYS = 60
const SESSION_CHANGE = 'gssg.me.session'

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Private browsing: the choice lasts until the page closes.
  }
}

function useScreen(): [string, (screen: string) => void] {
  const read = () => window.location.hash.slice(1)
  const [screen, setScreen] = useState(read)
  useEffect(() => {
    const onChange = () => {
      setScreen(read())
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  return [
    screen,
    (next) => {
      window.location.hash = next
      window.history.replaceState({ portal: true }, '')
    },
  ]
}

export function PortalApp() {
  const [lang, setLang] = useState<Lang>(() => (stored('gssg.me.lang') === 'en' ? 'en' : 'ar'))
  const [big, setBig] = useState(() => stored('gssg.me.big') === '1')
  const [person, setPerson] = useState<'checking' | 'out' | 'offer' | 'in' | 'failed' | 'exitFailed'>('checking')
  const [reason, setReason] = useState<string | null>(null)
  const [screen, go] = useScreen()
  const generation = useRef(0)
  const directLink = useRef(Boolean(window.location.hash && !window.history.state?.portal))
  const [activePage, setActivePage] = useState(0)
  const s = STRINGS[lang]

  const chooseLang = useCallback((next: Lang) => {
    store('gssg.me.lang', next)
    setLang(next)
  }, [])

  useEffect(() => {
    document.documentElement.lang = lang
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr'
    document.title = s.welcome
  }, [lang, s])

  const failed = useCallback((error: unknown, retry: 'failed' | 'exitFailed' = 'failed') => {
    if (error instanceof PortalError && error.status === 401) {
      setReason(null)
      setPerson('out')
      return
    }
    setReason(error instanceof PortalError ? error.code : 'UNKNOWN')
    setPerson(retry)
  }, [])
  const enter = useCallback((): void => {
    const current = ++generation.current
    void portal.me().then(
      (me) => {
        if (current !== generation.current) return
        if (directLink.current && window.location.hash) {
          const destination = window.location.href
          window.history.replaceState(null, '', destination.split('#')[0])
          window.history.pushState({ portal: true }, '', destination)
        }
        directLink.current = false
        // Before the person chose a language here, use the one the office has.
        if (!stored('gssg.me.lang')) chooseLang(me.language)
        setActivePage(current)
        setPerson('in')
      },
      (error: unknown) => {
        if (current === generation.current) failed(error)
      },
    )
  }, [chooseLang, failed])
  useEffect(enter, [enter])
  const finishSetup = useCallback(() => {
    if (activePage === generation.current) enter()
  }, [activePage, enter])

  function exit() {
    const current = ++generation.current
    window.speechSynthesis?.cancel()
    go('')
    setPerson('checking')
    void portal.logout().then(
      () => {
        if (current !== generation.current) return
        store(SESSION_CHANGE, crypto.randomUUID())
        setReason(null)
        setPerson('out')
      },
      (error: unknown) => {
        if (current === generation.current) failed(error, 'exitFailed')
      },
    )
  }

  const closePage = useCallback(() => {
    ++generation.current
    window.speechSynthesis?.cancel()
    window.location.hash = ''
    setReason('PORTAL_SIGN_IN')
    setPerson('out')
  }, [])
  const signedOut = useCallback(() => {
    // A refusal from an earlier upload must not close a later sign-in.
    if (activePage === generation.current) closePage()
  }, [activePage, closePage])
  useEffect(() => {
    const onChange = (event: StorageEvent) => {
      if (event.key === SESSION_CHANGE && person !== 'out') closePage()
    }
    window.addEventListener('storage', onChange)
    return () => window.removeEventListener('storage', onChange)
  }, [closePage, person])
  const page = useMemo(() => ({ lang, s, go, signedOut }), [lang, s, go, signedOut])

  return (
    <Page value={page}>
      <div
        className="min-h-dvh bg-background pb-[max(2rem,env(safe-area-inset-bottom))] text-foreground"
        style={{ fontSize: big ? 23 : 18, lineHeight: 1.55 }}
      >
        <header className="border-b-2 border-border bg-surface pt-[env(safe-area-inset-top)]">
          <div className="mx-auto flex max-w-xl flex-wrap items-center gap-x-2 px-4 py-2">
            <img src="/brand/gssg-wordmark.png" alt="GSSG" className="me-auto h-5 w-auto" />
            <HeaderButton
              Icon={big ? ZoomOut : ZoomIn}
              label={big ? s.normal : s.bigger}
              onClick={() => {
                store('gssg.me.big', big ? '0' : '1')
                setBig(!big)
              }}
            />
            <HeaderButton
              Icon={Languages}
              label={s.otherLanguage}
              onClick={() => chooseLang(lang === 'ar' ? 'en' : 'ar')}
            />
          </div>
        </header>
        <main className="mx-auto max-w-xl px-4 pt-5">
          {person === 'checking' && <p role="status" className="py-12 text-center">{s.loading}</p>}
          {(person === 'failed' || person === 'exitFailed') && (
            <div className="space-y-4 py-8">
              <Problem code={reason} />
              <BigButton onClick={person === 'exitFailed' ? exit : enter}>{s.retry}</BigButton>
            </div>
          )}
          {person === 'out' && (
            <SignIn
              key={activePage}
              reason={reason}
              onDone={(offerPhone) => {
                // SignIn has already placed Home beneath the requested destination.
                directLink.current = false
                store(SESSION_CHANGE, crypto.randomUUID())
                setReason(null)
                if (offerPhone) {
                  setActivePage(++generation.current)
                  setPerson('offer')
                } else {
                  setPerson('checking')
                  enter()
                  setActivePage(generation.current)
                }
              }}
            />
          )}
          {person === 'offer' && <OfferPhone onDone={finishSetup} />}
          {person === 'in' && (
            <RequestDrafts>
              <SignedIn screen={screen} onExit={exit} />
            </RequestDrafts>
          )}
        </main>
      </div>
    </Page>
  )
}

function HeaderButton({ Icon, label, onClick }: { Icon: LucideIcon; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-[2.75rem] items-center gap-1 rounded-lg px-1.5 text-[0.8em] font-semibold text-primary-text focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring"
    >
      <Icon className="size-5" aria-hidden />
      {label}
    </button>
  )
}

function SignedIn({ screen, onExit }: { screen: string; onExit: () => void }) {
  const home = screen === '' || screen === 'sent'
  // Read again whenever the first screen comes back, so an answer from the office shows.
  const me = useLoad(portal.me, home ? 'home' : 'inside')
  const [name, detail] = screen.split('/')
  switch (name) {
    case 'sent':
      return <Sent />
    case 'leaves':
      return <Leaves />
    case 'attendance':
      return <Attendance />
    case 'violations':
      return <Violations />
    case 'requests':
      return <Requests />
    case 'services':
      return <Services />
  }
  return (
    <Loaded from={me}>
      {(data) =>
        name === 'ask' && detail ? (
          <AskService key={detail} me={data} name={detail} />
        ) : name === 'details' ? (
          <Details me={data} />
        ) : name === 'mobile' ? (
          <ChangeMobile me={data} />
        ) : name === 'photo' ? (
          <ChangePhoto me={data} />
        ) : name === 'document' && (detail === 'uae_id' || detail === 'passport') ? (
          <SendDocument key={detail} me={data} doc={detail} />
        ) : (
          <Home me={data} onExit={onExit} />
        )
      }
    </Loaded>
  )
}

function Home({ me, onExit }: { me: Me; onExit: () => void }) {
  const { s, lang, go } = usePage()
  const full = (lang === 'ar' && me.name_ar) || me.name_en
  const first = full.trim().split(/\s+/)[0] ?? full
  const waiting = me.documents.filter((d) => me.pending_fields.includes(d.doc_type))
  const urgent = me.documents.filter(
    (d) => !me.pending_fields.includes(d.doc_type) && (d.days_remaining == null || d.days_remaining <= SOON_DAYS),
  )
  const line = (d: Me['documents'][number]): string => {
    const doc = s.docs[d.doc_type]
    if (d.days_remaining == null) return s.docMissing(doc)
    return d.days_remaining < 0 ? s.docExpired(doc) : s.docSoon(doc, d.days_remaining)
  }
  // Without a mobile the page opens with the card number alone, and nobody can be told about it.
  const askMobile = !me.mobile_hint && !me.pending_fields.includes('mobile')
  const balance = me.balance
  const left = balance ? s.days(Math.floor(balance.annual_remaining)) : null
  const spoken = [
    s.hello(first),
    balance?.eligible ? `${s.leaveLeft}: ${left}` : '',
    askMobile ? s.noMobile : '',
    ...(urgent.length ? urgent.map(line) : waiting.length || askMobile ? [] : [s.allGood]),
    ...waiting.map((d) => s.docWaiting(s.docs[d.doc_type])),
  ].filter(Boolean)

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {me.photo_version && (
          <CurrentPhoto
            version={me.photo_version}
            alt=""
            className="size-16 shrink-0 rounded-full border-2 border-border bg-surface object-cover object-top"
          />
        )}
        <div className="min-w-0 flex-1">
          <h1 className="text-[1.6em] font-bold leading-tight">{s.hello(first)}</h1>
          <p className="text-muted-foreground">{formatDate(new Date().toISOString(), lang, false)}</p>
          {me.last_opened && (
            <p className="text-[0.85em] text-muted-foreground">{s.lastOpened(formatMoment(me.last_opened, lang))}</p>
          )}
        </div>
        <ReadAloud text={spoken.join('. ')} />
      </div>

      <section className="rounded-2xl border-2 border-border bg-surface p-5">
        {balance?.eligible ? (
          <>
            <p className="font-medium text-muted-foreground">{s.leaveLeft}</p>
            <p className="text-[2.2em] font-bold leading-tight">{left}</p>
          </>
        ) : (
          <p>{me.joined ? s.notEligible : s.noStart}</p>
        )}
      </section>

      {(urgent.length > 0 || askMobile) && (
        <section className="space-y-3" aria-labelledby="needs">
          <h2 id="needs" className="text-[1.1em] font-bold">{s.needsYou}</h2>
          {urgent.map((d) => (
            <div key={d.doc_type} className="space-y-3 rounded-2xl border-2 border-warning bg-warning-soft p-4">
              <p className="flex items-start gap-3 font-semibold">
                <AlertTriangle className="mt-0.5 size-7 shrink-0 text-warning" aria-hidden />
                {line(d)}
              </p>
              <BigButton onClick={() => go(`document/${d.doc_type}`)}>{s.docSend}</BigButton>
            </div>
          ))}
          {askMobile && (
            <div className="space-y-3 rounded-2xl border-2 border-warning bg-warning-soft p-4">
              <p className="flex items-start gap-3 font-semibold">
                <AlertTriangle className="mt-0.5 size-7 shrink-0 text-warning" aria-hidden />
                {s.noMobile}
              </p>
              <BigButton onClick={() => go('mobile')}>{s.addMobile}</BigButton>
            </div>
          )}
        </section>
      )}
      {waiting.map((d) => (
        <Note key={d.doc_type} Icon={Send}>{s.docWaiting(s.docs[d.doc_type])}</Note>
      ))}
      {urgent.length === 0 && waiting.length === 0 && !askMobile && <Note Icon={CheckCircle2}>{s.allGood}</Note>}

      <Tiles
        title={s.askTitle}
        tiles={[
          ['ask/leave', CalendarPlus, s.services['leave'] ?? ''],
          ['ask/letter', FileText, s.services['letter'] ?? ''],
          ['services', LayoutGrid, s.allServices],
          ['requests', Send, s.myRequests, me.pending_requests ? s.waitingCount(me.pending_requests) : ''],
        ]}
      />
      <Tiles
        title={s.seeTitle}
        tiles={[
          ['leaves', CalendarDays, s.myLeave],
          ['attendance', Clock, s.myAttendance],
          ['violations', ShieldAlert, s.myViolations],
          ['details', UserRound, s.myDetails],
        ]}
      />
      <BigButton quiet onClick={onExit}>
        <LogOut className="size-6" aria-hidden />
        {s.exit}
      </BigButton>
    </div>
  )
}

function Note({ Icon, children }: { Icon: LucideIcon; children: string }) {
  return (
    <p className="flex items-center gap-3 rounded-2xl border-2 border-success/40 bg-success-soft p-4 font-semibold">
      <Icon className="size-7 shrink-0 text-success" aria-hidden />
      {children}
    </p>
  )
}

function Tiles({ title, tiles }: { title: string; tiles: [string, LucideIcon, string, string?][] }) {
  const { go } = usePage()
  return (
    <section className="space-y-3">
      <h2 className="text-[1.1em] font-bold">{title}</h2>
      <div className="grid grid-cols-2 gap-3">
        {tiles.map(([to, Icon, label, extra]) => (
          <button
            key={to}
            type="button"
            onClick={() => go(to)}
            className="flex min-h-[7rem] flex-col items-start justify-between gap-3 rounded-2xl border-2 border-border bg-surface p-4 text-start font-semibold leading-snug active:bg-surface-tinted focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring"
          >
            <Icon className="size-8 text-primary-text" strokeWidth={1.8} aria-hidden />
            <span>
              {label}
              {extra && <span className="block text-[0.8em] font-medium text-warning">{extra}</span>}
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}

/** Speaks the first screen. Shown only when the phone has a voice for this language. */
function ReadAloud({ text }: { text: string }) {
  const { s, lang } = usePage()
  const synth = window.speechSynthesis as SpeechSynthesis | undefined
  const [voices, setVoices] = useState(() => synth?.getVoices() ?? [])
  const [speaking, setSpeaking] = useState(false)
  useEffect(() => {
    if (!synth) return
    const update = () => setVoices(synth.getVoices())
    synth.addEventListener?.('voiceschanged', update)
    return () => {
      synth.removeEventListener?.('voiceschanged', update)
      synth.cancel()
    }
  }, [synth])
  const voice = voices.find((v) => v.lang.toLowerCase().startsWith(lang))
  if (!synth || !voice) return null
  return (
    <button
      type="button"
      onClick={() => {
        synth.cancel()
        if (speaking) {
          setSpeaking(false)
          return
        }
        const speech = new SpeechSynthesisUtterance(text)
        speech.voice = voice
        speech.lang = voice.lang
        speech.rate = 0.9
        speech.onend = speech.onerror = () => setSpeaking(false)
        setSpeaking(true)
        synth.speak(speech)
      }}
      className="flex min-h-[3rem] items-center gap-2 rounded-xl border-2 border-border-strong bg-surface px-4 font-semibold focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring"
    >
      {speaking ? <Square className="size-5" aria-hidden /> : <Volume2 className="size-6" aria-hidden />}
      {speaking ? s.stopReading : s.readAloud}
    </button>
  )
}

