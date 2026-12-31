import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  Banknote,
  BookUser,
  BriefcaseBusiness,
  CalendarPlus,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  DoorOpen,
  FileText,
  HandCoins,
  Landmark,
  MessageCircleQuestion,
  type LucideIcon,
} from 'lucide-react'

import { shrinkPhoto } from '@/lib/shrinkPhoto'

import { portal, PortalError, type DocType, type Me, type Service, type ServiceField, type ServicePaper } from './api'
import { PaperPick, type Picked } from './PaperPick'
import { FIELD, useLoad, usePage } from './page'
import { BigButton, Choice, CurrentPhoto, Loaded, Problem, Rows, Screen } from './parts'
import { latinDigits, organizationDate, type Strings } from './strings'

const ICONS: Record<string, LucideIcon> = {
  leave: CalendarPlus,
  back_to_work: BriefcaseBusiness,
  leave_permit: DoorOpen,
  letter: FileText,
  salary_transfer: Landmark,
  salary_advance: HandCoins,
  loan: Banknote,
  passport: BookUser,
  other: MessageCircleQuestion,
}

interface Submission {
  busy: boolean
  problem: string | null
}

interface DraftSnapshot {
  drafts: Map<string, unknown>
  earlier: Set<string>
  submissions: Map<string, Submission>
}

interface DraftStore {
  earlier: Set<string>
  read<T>(key: string): T | undefined
  submission(key: string): Submission | undefined
  update<T>(key: string, change: (now: T | undefined) => T | undefined): void
  begin(key: string): boolean
  fail(key: string, problem: string): void
  acknowledge(key: string, submitted: unknown): boolean
  resize<T>(
    key: string,
    pending: Picked,
    apply: (draft: T | undefined, blob: Blob) => T | undefined,
  ): void
}

const Drafts = createContext<DraftStore | null>(null)

/** Unfinished forms, kept in memory above the route switch while this session stays open. */
export function RequestDrafts({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<DraftSnapshot>(() => ({
    drafts: new Map(),
    earlier: new Set(),
    submissions: new Map(),
  }))
  const saved = useRef<DraftSnapshot>(snapshot)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const store = useMemo<DraftStore>(() => {
    const commit = (next: DraftSnapshot) => {
      saved.current = next
      setSnapshot(next)
    }
    return {
      earlier: snapshot.earlier,
      read<T>(key: string): T | undefined {
        return saved.current.drafts.get(key) as T | undefined
      },
      submission(key: string): Submission | undefined {
        return saved.current.submissions.get(key)
      },
      update<T>(key: string, change: (now: T | undefined) => T | undefined): void {
        const current = saved.current.drafts.get(key) as T | undefined
        const next = change(current)
        if (next === current) return
        const drafts = new Map(saved.current.drafts)
        drafts.set(key, next)
        commit({ ...saved.current, drafts })
      },
      begin(key: string): boolean {
        if (!active.current || saved.current.submissions.get(key)?.busy) return false
        const submissions = new Map(saved.current.submissions)
        submissions.set(key, { busy: true, problem: null })
        commit({ ...saved.current, submissions })
        return true
      },
      fail(key: string, problem: string): void {
        if (!active.current) return
        const submissions = new Map(saved.current.submissions)
        submissions.set(key, { busy: false, problem })
        commit({ ...saved.current, submissions })
      },
      acknowledge(key: string, submitted: unknown): boolean {
        if (!active.current) return false
        const current = saved.current.drafts.get(key)
        const submissions = new Map(saved.current.submissions)
        submissions.delete(key)
        if (current !== submitted) {
          // A later submission may already have cleared the draft.
          if (current !== undefined && !saved.current.earlier.has(key)) {
            const earlier = new Set(saved.current.earlier).add(key)
            commit({ ...saved.current, earlier, submissions })
          } else {
            commit({ ...saved.current, submissions })
          }
          return false
        }
        const drafts = new Map(saved.current.drafts)
        drafts.delete(key)
        const earlier = new Set(saved.current.earlier)
        earlier.delete(key)
        commit({ drafts, earlier, submissions })
        return true
      },
      resize<T>(
        key: string,
        pending: Picked,
        apply: (draft: T | undefined, blob: Blob) => T | undefined,
      ): void {
        void shrinkPhoto(pending.blob, 2000).then((blob) => {
          if (!active.current) return
          this.update<T>(key, (current) => apply(current, blob))
        })
      },
    }
  }, [snapshot])
  return <Drafts.Provider value={store}>{children}</Drafts.Provider>
}

function useDrafts(): DraftStore {
  const store = useContext(Drafts)
  if (!store) throw new Error('Outside the request drafts')
  return store
}

const draftKey = (me: Me, form: string): string => `${me.employee_id}:${form}`

type ResizeDraft<T> = (pending: Picked, apply: (draft: T | undefined, blob: Blob) => T | undefined) => void

function useDraft<T>(
  key: string,
  initial: () => T,
): [T, (next: T | ((now: T) => T)) => void, ResizeDraft<T>] {
  const store = useDrafts()
  const saved = store.read<T>(key)
  const value = saved === undefined ? initial() : saved
  const set = useCallback(
    (next: T | ((now: T) => T)) => {
      store.update<T>(key, (current) => {
        const now = current === undefined ? initial() : current
        return typeof next === 'function' ? (next as (now: T) => T)(now) : next
      })
    },
    [store, key, initial],
  )
  const resize = useCallback(
    (pending: Picked, apply: (draft: T | undefined, blob: Blob) => T | undefined) => {
      store.resize(key, pending, apply)
    },
    [store, key],
  )
  return [value, set, resize]
}

function useAsk(me: Me, form: string) {
  const { go, signedOut } = usePage()
  const drafts = useDrafts()
  const key = draftKey(me, form)
  const sentEarlier = drafts.earlier.has(key)
  const submission = drafts.submission(key)
  return {
    busy: submission?.busy ?? false,
    problem: submission?.problem ?? null,
    sentEarlier,
    // Replaces the form in the history, so "back" never returns to a form already sent.
    submit: async (work: () => Promise<unknown>) => {
      if (!drafts.begin(key)) return
      const submitted = drafts.read(key)
      try {
        await work()
      } catch (error) {
        const code = error instanceof PortalError ? error.code : 'UNKNOWN'
        if (code === 'PORTAL_SIGN_IN') signedOut()
        else drafts.fail(key, code)
        return
      }
      // Back and Forward can remount the same draft while the send is in flight.
      if (!drafts.acknowledge(key, submitted) || window.location.hash.slice(1) !== form) return
      window.history.replaceState(null, '', '#')
      go('sent')
    },
  }
}

export function Sent() {
  const { s } = usePage()
  return (
    <div className="space-y-5 py-8 text-center" role="status">
      <CheckCircle2 className="mx-auto size-20 text-success" strokeWidth={1.6} aria-hidden />
      <h1 className="text-[1.6em] font-bold">{s.sent}</h1>
      <p>{s.sentBody}</p>
      <BigButton onClick={() => window.history.back()}>{s.done}</BigButton>
    </div>
  )
}

/** Everything the office does for an employee, with what each one needs. */
export function Services() {
  const { s, lang, go } = usePage()
  const from = useLoad(portal.services, 'services')
  const Arrow = lang === 'ar' ? ChevronLeft : ChevronRight
  return (
    <Screen title={s.allServices}>
      <Loaded from={from}>
        {(services) => (
          <Rows>
            {services.map((service) => {
              const Icon = ICONS[service.key] ?? FileText
              const needs = service.papers.filter((paper) => paper.required).map((paper) => s.papers[paper.key])
              return (
                <li key={service.key}>
                  <button
                    type="button"
                    onClick={() => go(`ask/${service.key}`)}
                    className="flex min-h-[4.5rem] w-full items-center gap-4 p-4 text-start focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-inset focus-visible:ring-ring active:bg-surface-tinted"
                  >
                    <Icon className="size-8 shrink-0 text-primary-text" strokeWidth={1.8} aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block font-semibold">{s.services[service.key]}</span>
                      {needs.length > 0 && (
                        <span className="block text-[0.85em] text-muted-foreground">
                          {s.youNeed} {needs.join(s.and)}
                        </span>
                      )}
                    </span>
                    <Arrow className="size-6 shrink-0 text-muted-foreground" aria-hidden />
                  </button>
                </li>
              )
            })}
          </Rows>
        )}
      </Loaded>
    </Screen>
  )
}

export function AskService({ me, name }: { me: Me; name: string }) {
  const { s } = usePage()
  const from = useLoad(portal.services, 'services')
  return (
    <Screen title={s.services[name] ?? s.allServices}>
      <Loaded from={from}>
        {(services) => {
          const service = services.find((one) => one.key === name)
          return service ? <ServiceForm me={me} service={service} /> : <Problem code="UNKNOWN" />
        }}
      </Loaded>
    </Screen>
  )
}

const START: Record<string, string> = { leave_type: 'Annual Leave', iban: 'AE' }

function wholeNumber(value: string): boolean {
  return /^[0-9]{1,7}$/.test(value) && Number(value) > 0
}

function filled(field: ServiceField, value: string): boolean {
  if (field.kind === 'iban') return value.replace(/\s/g, '').length === 23
  return !!value.trim()
}

function fieldOk(field: ServiceField, value: string): boolean {
  if (field.kind === 'number') return value === '' ? !field.required : wholeNumber(value)
  return !field.required || filled(field, value)
}

interface ServiceDraft {
  values: Record<string, string>
  papers: Record<string, Picked>
  lacking: string[]
}

function ServiceForm({ me, service }: { me: Me; service: Service }) {
  const { s } = usePage()
  const form = `ask/${service.key}`
  const { busy, problem, submit, sentEarlier } = useAsk(me, form)
  const [draft, setDraft, resize] = useDraft<ServiceDraft>(draftKey(me, form), () => ({
    values: Object.fromEntries(service.fields.map((field) => [field.key, START[field.key] ?? ''])),
    papers: {},
    lacking: [],
  }))
  const { values, papers, lacking } = draft
  const set = (key: string, value: string) =>
    setDraft((now) => ({
      ...now,
      values: {
        ...now.values,
        [key]: value,
        // The last day follows the first: it can never be before it.
        ...(key === 'start_date' && now.values['end_date'] && now.values['end_date'] < value
          ? { end_date: '' }
          : {}),
      },
    }))
  const pickPaper = (paperKey: string, picked: Picked) => {
    setDraft((now) => ({ ...now, papers: { ...now.papers, [paperKey]: picked } }))
    if (picked.pending) {
      resize(picked, (draft, blob) => {
        if (!draft || draft.papers[paperKey] !== picked) return draft
        return { ...draft, papers: { ...draft.papers, [paperKey]: { blob, name: picked.name } } }
      })
    }
  }
  const setMissing = (key: string, missing: boolean) =>
    setDraft((now) => ({
      ...now,
      lacking: missing ? [...now.lacking, key] : now.lacking.filter((one) => one !== key),
    }))

  const asked = service.papers.filter((paper) => !paper.only_if || values[paper.only_if[0]] === paper.only_if[1])
  const pending = Object.values(papers).some((paper) => paper.pending)
  const lacks = (paper: ServicePaper) => paper.may_lack && lacking.includes(paper.key)
  const start = values['start_date']
  const end = values['end_date']
  const length = start && end ? Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1 : 0
  const left = Math.floor(me.balance?.annual_remaining ?? 0)
  const complete =
    !pending &&
    service.fields.every((field) => fieldOk(field, values[field.key] ?? '')) &&
    asked.every((paper) => !paper.required || papers[paper.key] || lacks(paper))

  return (
    <form
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault()
        if (!complete) return
        void submit(() =>
          portal.ask(
            service.key,
            Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim())),
            asked.flatMap((paper) => {
              const picked = papers[paper.key]
              return picked && !picked.pending && !lacks(paper) ? [[paper.key, picked.blob] as const] : []
            }),
            asked.filter(lacks).map((paper) => paper.key),
          ),
        )
      }}
    >
      {service.key === 'salary_transfer' && <p>{s.transferBody}</p>}
      {service.fields.map((field) => (
        <OneField
          key={field.key}
          field={field}
          value={values[field.key] ?? ''}
          min={field.key === 'end_date' ? start : undefined}
          onChange={(value) => set(field.key, value)}
        />
      ))}
      {service.key === 'leave' && length > 0 && (
        <div role="status" className="rounded-2xl bg-primary-soft p-4 font-semibold text-primary-on-soft">
          <p>{s.leaveSum(length)}</p>
          {values['leave_type'] === 'Annual Leave' && length > left && (
            <p className="mt-1 font-medium">{s.leaveOver(s.days(left))}</p>
          )}
        </div>
      )}
      {asked.map((paper) => (
        <section key={paper.key} className="space-y-3 border-t-2 border-border pt-5">
          <div>
            <h2 className="text-[1.1em] font-bold">
              {s.papers[paper.key]} {!paper.required && <Optional />}
            </h2>
            {s.paperHints[paper.key] && <p className="text-muted-foreground">{s.paperHints[paper.key]}</p>}
          </div>
          {!lacks(paper) && (
            <PaperPick
              label={s.papers[paper.key] ?? ''}
              picked={papers[paper.key] ?? null}
              onPick={(picked) => pickPaper(paper.key, picked)}
            />
          )}
          {paper.may_lack && (
            <label className="flex min-h-[3rem] cursor-pointer items-center gap-3 font-medium">
              <input
                type="checkbox"
                checked={lacks(paper)}
                onChange={(event) => setMissing(paper.key, event.target.checked)}
                className="size-6 shrink-0 accent-primary"
              />
              {s.lack[paper.key]}
            </label>
          )}
        </section>
      ))}
      <Problem code={problem} />
      <EarlierSent sent={sentEarlier} />
      <BigButton type="submit" busy={busy} disabled={!complete}>{s.send}</BigButton>
    </form>
  )
}

function EarlierSent({ sent }: { sent: boolean }) {
  const { s } = usePage()
  if (!sent) return null
  return (
    <p role="status" className="rounded-xl border-2 border-success/40 bg-success-soft p-4 font-medium">
      {s.sentEarlier}
    </p>
  )
}

function Optional() {
  const { s } = usePage()
  return <span className="font-normal text-muted-foreground">{s.optional}</span>
}

function OneField({
  field,
  value,
  min,
  onChange,
}: {
  field: ServiceField
  value: string
  min: string | undefined
  onChange: (value: string) => void
}) {
  const { s } = usePage()
  const label: ReactNode = (
    <>
      {s.fields[field.key]} {!field.required && <Optional />}
    </>
  )
  if (field.kind === 'choice') {
    const names = s.options[field.key as keyof Strings['options']] as Record<string, string>
    return (
      <fieldset className="space-y-2">
        <legend className="font-semibold">{label}</legend>
        <Choice
          name={field.key}
          options={field.options.map((option) => [option, names[option] ?? option])}
          value={value}
          onChange={onChange}
        />
      </fieldset>
    )
  }
  if (field.kind === 'note')
    return (
      <label className="block font-semibold">
        {label}
        <textarea
          rows={3}
          maxLength={500}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className={`${FIELD} mt-2 py-3 font-normal`}
        />
      </label>
    )
  const typed = {
    date: { type: 'date', min: min || undefined },
    number: { inputMode: 'numeric', dir: 'ltr' },
    iban: { dir: 'ltr', autoCapitalize: 'characters', autoComplete: 'off', maxLength: 32 },
    text: { dir: 'auto', maxLength: 120 },
  }[field.kind] as React.InputHTMLAttributes<HTMLInputElement>
  const inputId = `${field.key}-input`
  const hintId = `${field.key}-hint`
  const badNumber = field.kind === 'number' && value !== '' && !wholeNumber(value)
  return (
    <div className="block font-semibold">
      <label htmlFor={inputId} className="block">
        {label}
      </label>
      {field.kind === 'iban' && <span id={hintId} className="block font-normal text-muted-foreground">{s.ibanHint}</span>}
      <input
        {...typed}
        id={inputId}
        aria-describedby={field.kind === 'number' || field.kind === 'iban' ? hintId : undefined}
        aria-invalid={badNumber || undefined}
        value={value}
        onChange={(event) => {
          const raw = event.target.value
          if (field.kind === 'number') onChange(latinDigits(raw))
          else onChange(field.kind === 'iban' ? latinDigits(raw).toUpperCase() : raw)
        }}
        className={`${FIELD} mt-2`}
      />
      {field.kind === 'number' && (
        <span id={hintId} className="block font-normal text-muted-foreground">
          {s.wholeNumber}
        </span>
      )}
    </div>
  )
}

export function ChangeMobile({ me }: { me: Me }) {
  const { s } = usePage()
  const form = 'mobile'
  const { busy, problem, submit, sentEarlier } = useAsk(me, form)
  const [draft, setDraft] = useDraft<{ value: string }>(draftKey(me, form), () => ({ value: '' }))
  const value = draft.value
  return (
    <Screen title={s.newMobile}>
      <p>{me.mobile_hint ? s.newMobileBody : s.firstMobileBody}</p>
      <input
        aria-label={s.newMobile}
        dir="ltr"
        type="tel"
        inputMode="tel"
        autoComplete="tel"
        maxLength={40}
        value={value}
        onChange={(event) => setDraft({ value: latinDigits(event.target.value) })}
        className={`${FIELD} font-semibold`}
      />
      <Problem code={problem} />
      <EarlierSent sent={sentEarlier} />
      <BigButton
        busy={busy}
        disabled={value.replace(/\D/g, '').length < 7}
        onClick={() => void submit(() => portal.askMobile(value))}
      >
        {s.send}
      </BigButton>
    </Screen>
  )
}

export function ChangePhoto({ me }: { me: Me }) {
  const { s } = usePage()
  const form = 'photo'
  const { busy, problem, submit, sentEarlier } = useAsk(me, form)
  const [draft, setDraft, resize] = useDraft<{ photo: Picked | null }>(draftKey(me, form), () => ({
    photo: null,
  }))
  const photo = draft.photo
  const pending = !!photo?.pending
  const pickPhoto = (picked: Picked) => {
    setDraft({ photo: picked })
    if (picked.pending) {
      resize(picked, (draft, blob) => {
        if (!draft || draft.photo !== picked) return draft
        return { ...draft, photo: { blob, name: picked.name } }
      })
    }
  }
  return (
    <Screen title={s.myPhoto}>
      {me.photo_version && !photo && (
        <CurrentPhoto
          version={me.photo_version}
          alt={s.photoNow}
          className="mx-auto h-56 w-auto rounded-2xl border-2 border-border bg-surface object-contain"
        />
      )}
      <p>{s.photoAdvice}</p>
      <PaperPick portrait label={s.myPhoto} picked={photo} onPick={pickPhoto} />
      <Problem code={problem} />
      <EarlierSent sent={sentEarlier} />
      <BigButton
        busy={busy}
        disabled={!photo || pending}
        onClick={() => photo && !pending && void submit(() => portal.askPhoto(photo.blob))}
      >
        {s.send}
      </BigButton>
    </Screen>
  )
}

export function SendDocument({ me, doc }: { me: Me; doc: DocType }) {
  const { s } = usePage()
  const form = `document/${doc}`
  const { busy, problem, submit, sentEarlier } = useAsk(me, form)
  const [draft, setDraft, resize] = useDraft<{ paper: Picked | null; expiry: string; number: string }>(
    draftKey(me, form),
    () => ({ paper: null, expiry: '', number: '' }),
  )
  const { paper, expiry, number } = draft
  const pending = !!paper?.pending
  const pickPaper = (picked: Picked) => {
    setDraft((now) => ({ ...now, paper: picked }))
    if (picked.pending) {
      resize(picked, (draft, blob) => {
        if (!draft || draft.paper !== picked) return draft
        return { ...draft, paper: { blob, name: picked.name } }
      })
    }
  }
  const label = s.docs[doc]
  // A renewed passport has a new number; an Emirates ID keeps its number for life.
  const asksNumber = doc === 'passport' || !me.documents.find((one) => one.doc_type === doc)?.on_file
  const enough = doc === 'uae_id' ? number.replace(/\D/g, '').length === 15 : number.trim().length >= 5
  const sendable =
    !!paper && !pending && !!expiry && expiry >= organizationDate(1) && (!asksNumber || enough)
  return (
    <Screen title={s.photoTitle(label)}>
      <section className="space-y-3">
        <h2 className="font-semibold">{s.photoStep}</h2>
        <PaperPick label={label} picked={paper} onPick={pickPaper} />
      </section>
      <label className="block font-semibold">
        {s.expiryStep}
        <input
          type="date"
          min={organizationDate(1)}
          value={expiry}
          onChange={(event) => setDraft((now) => ({ ...now, expiry: event.target.value }))}
          className={`${FIELD} mt-2`}
        />
      </label>
      {asksNumber && (
        <label className="block font-semibold">
          {s.numberStep[doc]}
          <input
            dir="ltr"
            inputMode={doc === 'uae_id' ? 'numeric' : 'text'}
            autoCapitalize="characters"
            autoComplete="off"
            maxLength={20}
            placeholder={doc === 'uae_id' ? '784-XXXX-XXXXXXX-X' : undefined}
            value={number}
            onChange={(event) => setDraft((now) => ({ ...now, number: latinDigits(event.target.value).toUpperCase() }))}
            className={`${FIELD} mt-2`}
          />
        </label>
      )}
      <Problem code={problem} />
      <EarlierSent sent={sentEarlier} />
      <BigButton
        busy={busy}
        disabled={!sendable}
        onClick={() => {
          if (!paper || !sendable) return
          void submit(() => {
            if (expiry < organizationDate(1)) throw new PortalError(422, 'PORTAL_EXPIRY')
            return portal.sendDocument(doc, expiry, asksNumber ? number : '', paper.blob)
          })
        }}
      >
        {s.send}
      </BigButton>
    </Screen>
  )
}
