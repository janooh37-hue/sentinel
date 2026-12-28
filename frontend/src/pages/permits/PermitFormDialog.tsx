/**
 * PermitFormDialog — issue a new permit, or edit one with its people and vehicles.
 *
 * On create the page is five sections beside a summary that says when the permit ends
 * and what is still missing; on a phone the sections become steps. An edit shows the same
 * sections filled in and saves them together, so the letter is made again only once.
 */
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Upload } from 'lucide-react'
import { toast } from '@/lib/toast'

import {
  api,
  ApiError,
  apiErrorMessage,
  type PermitAccessAreas,
  type PermitLocationZone,
  type PermitRead,
  type PermitUpdate,
  type PermitValidityPeriod,
} from '@/lib/api'
import { DialogRoot, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
// Generic labelled switch — same control the notify surfaces use.
import { NotifyEmployeeToggle as ToggleRow } from '@/components/notify/NotifyEmployeeToggle'
import { cn } from '@/lib/utils'
import { useIsMobile } from '@/lib/useIsMobile'
import { useLocalStorage } from '@/lib/useLocalStorage'
import { PeopleEditor } from './PeopleEditor'
import { VehiclesEditor } from './VehiclesEditor'
import { ValidityPicker } from './ValidityPicker'
import { fmtLongDate, periodEnd, todayISO } from './permitUtils'
import { permitEditNotice, reportPermitEdit } from './permitEdit'
import {
  hasScan,
  isBlankPerson,
  isBlankVehicle,
  isChanged,
  missingFields,
  newPerson,
  personPayload,
  savedPerson,
  savedVehicle,
  vehiclePayload,
  type PersonRow,
  type VehicleRow,
} from './rosterRows'
import { useLeaveGuard } from './useLeaveGuard'
import { loadPreviousPermit, sameName, usePreviousPermit } from './usePreviousPermit'

const LOCATION_ZONES: PermitLocationZone[] = ['green', 'red']
type FormAccessAreas = Required<PermitAccessAreas>
const EMPTY_ACCESS_AREAS: FormAccessAreas = { al_wathba_1: [], al_wathba_2: [], work_residence: false }
const inputCls =
  'h-11 w-full min-w-0 rounded-md border border-input bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-9'
const footerButtonCls = 'max-md:h-auto max-md:min-h-11 max-md:max-w-full max-md:whitespace-normal max-md:py-2 max-md:leading-snug'

const STEPS = ['company', 'access', 'people', 'vehicles', 'details'] as const
type Step = (typeof STEPS)[number]

interface Props {
  open: boolean
  /** When set, the dialog edits this permit's header instead of creating one. */
  permit?: PermitRead | null
  onOpenChange: (open: boolean) => void
  onSaved: (permit: PermitRead) => void
}

interface SavedPermit {
  permit: PermitRead
  /** Why the letter was not made again, when the edit itself stands. */
  letterError?: unknown
}

/** The entry a new row became. The server gives it to one already there with the same number. */
function entryOf<T extends { id: number }>(entries: T[], before: T[], taken: Set<number>, same: (entry: T) => boolean): number | undefined {
  const alike = entries.filter((entry) => !taken.has(entry.id) && same(entry))
  const id = (alike.find((entry) => !before.some((old) => old.id === entry.id)) ?? alike[0])?.id
  if (id !== undefined) taken.add(id)
  return id
}

function accessOf(permit: PermitRead | null | undefined): FormAccessAreas {
  const existing = permit?.access_areas
  return existing
    ? {
        al_wathba_1: [...(existing.al_wathba_1 ?? [])],
        al_wathba_2: [...(existing.al_wathba_2 ?? [])],
        work_residence: existing.work_residence,
      }
    : { ...EMPTY_ACCESS_AREAS, work_residence: permit?.zones.includes('work_residence') ?? false }
}

const sameAccess = (one: FormAccessAreas, other: FormAccessAreas): boolean =>
  one.work_residence === other.work_residence &&
  (['al_wathba_1', 'al_wathba_2'] as const).every((place) =>
    LOCATION_ZONES.every((zone) => one[place].includes(zone) === other[place].includes(zone)))

const isNoAccess = (areas: FormAccessAreas): boolean =>
  !areas.al_wathba_1.length && !areas.al_wathba_2.length && !areas.work_residence

export function PermitFormDialog(props: Props): React.JSX.Element | null {
  // Mounted per opening, so a reopen starts clean or from the record's current values.
  return props.open ? <PermitFormWindow key={props.permit?.id ?? 'new'} {...props} /> : null
}

function PermitFormWindow({ permit, onOpenChange, onSaved }: Props): React.JSX.Element {
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  // Editing is not in the URL, so Back closes the form and stays on the permit under it.
  const guard = useLeaveGuard(dirty, saving, permit ? () => onOpenChange(false) : undefined)
  const requestClose = (): void => guard.leave(() => onOpenChange(false))

  return (
    <DialogRoot open onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
      <DialogContent className="max-w-[min(100rem,calc(100%-1.5rem))]">
        <PermitForm
          permit={permit ?? null}
          onDirty={() => setDirty(true)}
          onSaving={setSaving}
          onCancel={requestClose}
          onDone={(saved) => {
            guard.release()
            onSaved(saved)
            onOpenChange(false)
          }}
        />
        {guard.element}
      </DialogContent>
    </DialogRoot>
  )
}

function PermitForm({
  permit,
  onDirty,
  onSaving,
  onCancel,
  onDone,
}: {
  permit: PermitRead | null
  onDirty: () => void
  onSaving: (saving: boolean) => void
  onCancel: () => void
  onDone: (permit: PermitRead) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const isMobile = useIsMobile()
  const isEdit = permit !== null
  const companyList = useId()

  const [company, setCompany] = useState(permit?.company ?? '')
  const [accessAreas, setAccessAreas] = useState<FormAccessAreas>(() => accessOf(permit))
  const [startDate, setStartDate] = useState(() => permit?.start_date.slice(0, 10) ?? todayISO())
  const [validity, setValidity] = useState<PermitValidityPeriod>(permit?.validity ?? { value: 1, unit: 'month' })
  const [purpose, setPurpose] = useState(permit?.purpose ?? '')
  // The manager who signs is nearly always the same one, so start from the last choice.
  const [lastManager, setLastManager] = useLocalStorage<number | null>('permits.lastManager', null)
  const [pickedManager, setPickedManager] = useState<number | null | undefined>(undefined)
  // On by default: a new permit should reach its signing manager without a second step.
  const [sendForApproval, setSendForApproval] = useState(true)
  // A permit must authorize at least one person, so create starts with one row.
  const [people, setPeople] = useState<PersonRow[]>(() => permit?.people.map(savedPerson) ?? [newPerson()])
  const [pasted, setPasted] = useState('')
  const [pastedVehicles, setPastedVehicles] = useState('')
  // What the last copy brought, to tell it from what was typed.
  const [copiedRows, setCopiedRows] = useState<{
    company: string
    keys: ReadonlySet<string>
    access: FormAccessAreas
    purpose: string
  } | null>(null)
  const [vehicles, setVehicles] = useState<VehicleRow[]>(() => permit?.vehicles.map(savedVehicle) ?? [])
  const [docFile, setDocFile] = useState<File | null>(null)
  const [step, setStep] = useState<Step>('company')
  const fileRef = useRef<HTMLInputElement>(null)

  const { data: managers } = useQuery({
    queryKey: ['managers-list'],
    queryFn: () => api.listManagers(),
    enabled: !isEdit,
    staleTime: 60_000,
  })
  const activeManagers = managers?.filter((manager) => manager.active) ?? []
  const managerId = pickedManager !== undefined
    ? pickedManager
    : (activeManagers.find((manager) => manager.id === lastManager)?.id ?? null)
  // The approval chain reaches the manager through his linked login account.
  const canRoute = Boolean(activeManagers.find((manager) => manager.id === managerId)?.user_id)

  const { companies, previous } = usePreviousPermit(company, !isEdit)

  const listed = people.filter((row) => !isBlankPerson(row))
  const listedVehicles = vehicles.filter((row) => !isBlankVehicle(row))
  const missingIds = listed.filter((row) => !hasScan(row)).length
  const missingLicences = listedVehicles.filter((row) => !hasScan(row)).length
  const peopleReading = people.some((row) => row.scan === 'reading')
  const vehiclesReading = !peopleReading && vehicles.some((row) => row.scan === 'reading')

  const hasLocationAccess = accessAreas.al_wathba_1.length > 0 || accessAreas.al_wathba_2.length > 0
  const hasAnyAccess = hasLocationAccess || accessAreas.work_residence
  const legacyLocationZones: PermitLocationZone[] =
    permit && permit.access_areas == null ? LOCATION_ZONES.filter((zone) => permit.zones.includes(zone)) : []
  const validPeriod = Number.isInteger(validity.value) && validity.value > 0
  const endDate = startDate && validPeriod ? periodEnd(startDate, validity) : null

  /** What stops the permit from being saved, each with the step that fixes it. */
  const blockers: { step: Step; text: string }[] = [
    ...(company.trim() ? [] : [{ step: 'company' as const, text: t('permits.form.needs.company') }]),
    ...(hasAnyAccess && (legacyLocationZones.length === 0 || hasLocationAccess)
      ? []
      : [{ step: 'access' as const, text: t('permits.form.needs.access') }]),
    ...(endDate ? [] : [{ step: 'access' as const, text: t('permits.form.needs.validity') }]),
    ...(peopleReading ? [{ step: 'people' as const, text: t('permits.form.needs.reading') }] : []),
    ...(vehiclesReading ? [{ step: 'vehicles' as const, text: t('permits.form.needs.reading') }] : []),
    ...(pasted.trim() ? [{ step: 'people' as const, text: t('permits.form.needs.pasted') }] : []),
    ...(pastedVehicles.trim() ? [{ step: 'vehicles' as const, text: t('permits.form.needs.pasted') }] : []),
    ...(listed.length > 0 || permit?.people.length === 0 ? [] : [{ step: 'people' as const, text: t('permits.form.needs.person') }]),
    ...listed.flatMap((row, index) =>
      missingFields(row).map((field) => ({
        step: 'people' as const,
        text: t(`permits.form.needs.${field}`, {
          who: row.name.trim() || t('permits.form.needs.personNo', { no: index + 1 }),
        }),
      })),
    ),
  ]

  const copyPrevious = useMutation({
    mutationFn: (id: number) => loadPreviousPermit(id),
    onSuccess: (copied) => {
      onDirty()
      // A second copy takes the place of the first: only one company's details belong here.
      const last = copiedRows
      const access = accessOf(copied.permit)
      const nextPurpose = copied.permit.purpose ?? ''
      setPeople((rows) => [...rows.filter((row) => !isBlankPerson(row) && !last?.keys.has(row.key)), ...copied.people])
      setVehicles((rows) => [...rows.filter((row) => !isBlankVehicle(row) && !last?.keys.has(row.key)), ...copied.vehicles])
      setAccessAreas((current) => (isNoAccess(current) || current === last?.access ? access : current))
      setPurpose((current) => (!current || current === last?.purpose ? nextPurpose : current))
      setCopiedRows({
        company: copied.permit.company,
        keys: new Set([...copied.people, ...copied.vehicles].map((row) => row.key)),
        access,
        purpose: nextPurpose,
      })
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })
  const copied = copyPrevious.isSuccess && copyPrevious.variables === previous?.id
  const copiedFromOther =
    copiedRows !== null &&
    !sameName(copiedRows.company, company) &&
    [...people, ...vehicles].some((row) => copiedRows.keys.has(row.key))
  const removeCopied = (): void => {
    if (!copiedRows) return
    setPeople((rows) => {
      const left = rows.filter((row) => !copiedRows.keys.has(row.key))
      return left.length > 0 ? left : [newPerson()]
    })
    setVehicles((rows) => rows.filter((row) => !copiedRows.keys.has(row.key)))
    setAccessAreas((current) => (current === copiedRows.access ? EMPTY_ACCESS_AREAS : current))
    setPurpose((current) => (current === copiedRows.purpose ? '' : current))
    setCopiedRows(null)
    copyPrevious.reset()
  }
  const canSave = blockers.length === 0 && !copyPrevious.isPending

  const gone = <T extends { id: number }>(entries: T[], rows: { id?: number }[]): number[] =>
    entries.filter((entry) => !rows.some((row) => row.id === entry.id)).map((entry) => entry.id)
  const changedPeople = listed.filter((row) => isChanged(row.saved, personPayload(row)))
  const changedVehicles = listedVehicles.filter((row) => isChanged(row.saved, vehiclePayload(row)))
  /** Only scans were added. They are not in the letter, so it and its approval can stay. */
  const onlyScans =
    permit !== null &&
    [...listed, ...listedVehicles].some((row) => row.file) &&
    changedPeople.length + changedVehicles.length === 0 &&
    gone(permit.people, people).length + gone(permit.vehicles, vehicles).length === 0 &&
    company.trim() === permit.company &&
    startDate === permit.start_date.slice(0, 10) &&
    validity.value === permit.validity.value && validity.unit === permit.validity.unit &&
    purpose.trim() === (permit.purpose ?? '') &&
    permit.access_areas != null && sameAccess(accessAreas, accessOf(permit))

  /** A try of which it is not known whether it was saved, and how to tell. */
  const unanswered = useRef<{ err: unknown; stands: (now: PermitRead) => boolean } | null>(null)
  /** Whether this edit is on the permit although the save failed: its answer was lost, or only
   *  the new letter could not be made. Sent again, a car without a plate would be added twice. */
  const stands = (now: PermitRead): boolean => {
    if (!permit || now.updated_at === permit.updated_at) return false
    /** Each saved row by its own id, and each new one by an entry of its own that was not there. */
    const holds = <T extends { id: number }>(entries: T[], old: T[], id: number | undefined, taken: Set<number>, same: (entry: T) => boolean): boolean => {
      const own = entries.find((entry) =>
        (id === undefined ? !old.some((one) => one.id === entry.id) && !taken.has(entry.id) : entry.id === id) && same(entry))
      if (own) taken.add(own.id)
      return own !== undefined
    }
    const [people, vehicles] = [new Set<number>(), new Set<number>()]
    return (
      now.company === company.trim() && now.start_date.slice(0, 10) === startDate &&
      (now.purpose ?? '') === purpose.trim() && now.access_areas != null && sameAccess(accessOf(now), accessAreas) &&
      now.validity.value === validity.value && now.validity.unit === validity.unit &&
      gone(permit.people, listed).every((id) => now.people.every((entry) => entry.id !== id)) &&
      gone(permit.vehicles, listedVehicles).every((id) => now.vehicles.every((entry) => entry.id !== id)) &&
      changedPeople.every((row) => holds(now.people, permit.people, row.id, people, (entry) => !isChanged(savedPerson(entry).saved, personPayload(row)))) &&
      changedVehicles.every((row) => holds(now.vehicles, permit.vehicles, row.id, vehicles, (entry) => !isChanged(savedVehicle(entry).saved, vehiclePayload(row))))
    )
  }

  /** Saves the header, people and vehicles together, then attaches the new scans. */
  const saveEdit = async (before: PermitRead, header: PermitUpdate): Promise<SavedPermit> => {
    let saved = before
    let letterError: unknown
    const last = unanswered.current
    // Not knowing is no reason to send it again: this fails until the permit can be read.
    const now = last && await api.getPermit(before.id)
    if (last && now && last.stands(now)) {
      // The form was changed after the try that was saved, so its rows are no longer new.
      if (!stands(now)) throw new ApiError(409, 'PERMIT_ROSTER_CHANGED', 'The permit was saved already. Reopen it.')
      saved = now
      letterError = last.err
    } else if (!onlyScans) {
      try {
        saved = await api.updatePermit(before.id, {
          ...header,
          people: changedPeople.map((row) => ({ id: row.id, ...personPayload(row) })),
          vehicles: changedVehicles.map((row) => ({ id: row.id, ...vehiclePayload(row) })),
          remove_people: gone(before.people, people),
          remove_vehicles: gone(before.vehicles, vehicles),
        })
      } catch (err) {
        const refused = err instanceof ApiError && [401, 403, 409, 422].includes(err.status)
        unanswered.current = refused ? null : { err, stands }
        const found = refused ? null : await api.getPermit(before.id).catch(() => null)
        // Without an answer the server may still be saving it, so the next try looks again.
        if (found && !stands(found) && err instanceof ApiError) unanswered.current = null
        if (!found || !stands(found)) throw err
        saved = found
        letterError = err
      }
    }
    const takenPeople = new Set<number>()
    const takenVehicles = new Set<number>()
    const { people: savedPeople, vehicles: savedVehicles } = saved
    let failed = 0
    for (const row of [...listed, ...listedVehicles]) {
      const isPerson = 'uae_id' in row
      const id = row.id ?? (isPerson
        ? entryOf(savedPeople, before.people, takenPeople, (person) => !isChanged(savedPerson(person).saved, personPayload(row)))
        : entryOf(savedVehicles, before.vehicles, takenVehicles, (vehicle) => !isChanged(savedVehicle(vehicle).saved, vehiclePayload(row))))
      if (!row.file) continue
      if (id === undefined) {
        failed += 1
        continue
      }
      try {
        saved = await (isPerson
          ? api.uploadPersonDocument(before.id, id, row.file, false)
          : api.uploadVehicleDocument(before.id, id, row.file, false))
      } catch {
        failed += 1
      }
    }
    if (failed > 0) toast.warning(t('permits.attachFailed', { count: failed }), { reference: saved.permit_no ?? undefined })
    return { permit: saved, letterError }
  }

  const mutation = useMutation({
    onMutate: () => onSaving(true),
    onSettled: () => onSaving(false),
    mutationFn: async (): Promise<SavedPermit> => {
      const header = {
        company: company.trim(),
        access_areas: accessAreas,
        start_date: startDate,
        validity,
        purpose: purpose.trim() || null,
      }
      if (permit) return saveEdit(permit, header)

      let created = await api.createPermit({
        ...header,
        manager_id: managerId,
        send_for_approval: sendForApproval,
        people: listed.map(personPayload),
        vehicles: listedVehicles.map(vehiclePayload),
      })
      // Scans are attached after the permit exists. A failure leaves the permit standing,
      // so it is counted and reported once instead of failing the save.
      const { id } = created
      const uploads: (() => Promise<PermitRead>)[] = []
      if (docFile) uploads.push(() => api.uploadPermitDocument(id, docFile))
      // The server returns people and vehicles in the order they were sent.
      listed.forEach((row, index) => {
        const { file } = row
        const person = created.people?.[index]
        if (file && person) uploads.push(() => api.uploadPersonDocument(id, person.id, file, false))
      })
      listedVehicles.forEach((row, index) => {
        const { file } = row
        const vehicle = created.vehicles?.[index]
        if (file && vehicle) uploads.push(() => api.uploadVehicleDocument(id, vehicle.id, file, false))
      })
      let failed = 0
      for (const upload of uploads) {
        try {
          created = await upload()
        } catch {
          failed += 1
        }
      }
      if (failed > 0) toast.warning(t('permits.attachFailed', { count: failed }), { reference: created.permit_no ?? undefined })
      return { permit: created }
    },
    onSuccess: ({ permit: data, letterError }) => {
      void qc.invalidateQueries({ queryKey: ['permits-list'] })
      void qc.invalidateQueries({ queryKey: ['permits-summary'] })
      if (permit) {
        void qc.invalidateQueries({ queryKey: ['permit', data.id] })
        void qc.invalidateQueries({ queryKey: ['books', 'permit'] })
        if (letterError !== undefined) {
          // Only an answer from the server tells that the letter failed.
          const known = letterError instanceof ApiError && !letterError.code.startsWith('HTTP_')
          toast.error(known
            ? t('permits.form.savedWithoutLetter', { reason: apiErrorMessage(letterError) })
            : t('permits.form.savedUnanswered'), { reference: data.permit_no ?? undefined })
        } else if (onlyScans) toast.success(t('common.savedToast'), { reference: data.permit_no ?? undefined })
        else reportPermitEdit(t, permit, data)
      } else {
        // The page owns the "issued" toast (it knows the new permit_no).
        // Without the list there was no choice to remember.
        if (managers) setLastManager(managerId)
      }
      onDone(data)
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })

  const toggleZone = (location: 'al_wathba_1' | 'al_wathba_2', zone: PermitLocationZone): void =>
    setAccessAreas((current) => ({
      ...current,
      [location]: current[location].includes(zone)
        ? current[location].filter((value) => value !== zone)
        : [...current[location], zone],
    }))

  const stepped = isMobile
  const stepIndex = STEPS.indexOf(step)
  // The dialog has one description. On an edit it is the notice about the letter.
  const StepText = permit ? 'p' : DialogDescription
  const isLastStep = stepIndex === STEPS.length - 1
  const shows = (section: Step): boolean => !stepped || step === section
  const longEnd = endDate ? fmtLongDate(endDate, i18n.language) : null

  const stillNeeded = blockers.length > 0 ? (
    <div className="rounded-lg bg-warning-soft p-3 text-warning">
      <p className="font-semibold">{t('permits.form.stillNeeded')}</p>
      <ul className="mt-1 list-disc ps-4">
        {blockers.slice(0, 6).map((blocker, index) => (
          <li key={`${index} ${blocker.text}`}>
            {stepped ? (
              <button type="button" className="min-h-11 text-start underline underline-offset-2" onClick={() => setStep(blocker.step)}>
                {blocker.text}
              </button>
            ) : (
              blocker.text
            )}
          </li>
        ))}
      </ul>
      {blockers.length > 6 && <p className="mt-1">{t('permits.form.stillMore', { count: blockers.length - 6 })}</p>}
    </div>
  ) : null

  const zoneButton = (pressed: boolean, dot: string, label: string, onClick: () => void, key?: string): React.JSX.Element => (
    <button
      key={key}
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        'inline-flex min-h-11 min-w-0 items-center gap-1.5 rounded-md border px-3 py-1.5 text-start text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none md:min-h-9',
        pressed ? 'border-primary bg-primary-soft text-primary-on-soft' : 'border-border text-muted-foreground hover:bg-surface-tinted',
      )}
    >
      <span className={cn('h-2.5 w-2.5 shrink-0 rounded-full', dot)} aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
      {pressed && <Check className="ms-auto h-3.5 w-3.5 shrink-0" aria-hidden />}
    </button>
  )

  return (
    <>
      <DialogHeader className="pe-12">
        <DialogTitle className="text-base">{t(isEdit ? 'permits.form.editTitle' : 'permits.form.newTitle')}</DialogTitle>
        {(stepped || !permit) && (
          <StepText className="text-sm text-muted-foreground">
            {stepped
              ? t('permits.form.stepOf', { no: stepIndex + 1, total: STEPS.length, name: t(`permits.form.sections.${step}`) })
              : t('permits.form.help')}
          </StepText>
        )}
        {stepped && (
          <div className="mt-2 flex gap-1" aria-hidden>
            {STEPS.map((name, index) => (
              <span key={name} className={cn('h-1 flex-1 rounded-full', index <= stepIndex ? 'bg-primary' : 'bg-border')} />
            ))}
          </div>
        )}
      </DialogHeader>

      <div
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4 text-sm max-md:px-3"
        // The form closes once saved, so nothing may be typed or dropped into it meanwhile.
        inert={mutation.isPending}
        onChange={onDirty}
        onDrop={onDirty}
        onClick={(e) => {
          // Zone, validity and row buttons change the form without a change event.
          if ((e.target as HTMLElement).closest('button')) onDirty()
        }}
      >
        <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_17rem] lg:items-start lg:gap-5">
          <div className="flex min-w-0 flex-col gap-6">
            {shows('company') && (
              <Section title={t('permits.form.sections.company')}>
                <label className="flex flex-col gap-1.5">
                  <span className="text-xs text-muted-foreground">{t('permits.form.company')}</span>
                  <input
                    className={inputCls}
                    // The copy belongs to this company, so the name waits for it.
                    disabled={copyPrevious.isPending}
                    value={company}
                    dir="auto"
                    list={companyList}
                    autoComplete="off"
                    onChange={(e) => setCompany(e.target.value)}
                    autoFocus
                  />
                  <datalist id={companyList}>
                    {companies.map((name) => <option key={name} value={name} />)}
                  </datalist>
                </label>
                {copiedFromOther && (
                  <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warning-soft px-3 py-2.5 text-warning">
                    <span className="min-w-0">{t('permits.form.copiedOther', { company: copiedRows.company })}</span>
                    <Button type="button" variant="outline" size="sm" className="h-11 md:h-8" onClick={removeCopied}>
                      {t('permits.form.removeCopied')}
                    </Button>
                  </div>
                )}
                {previous && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-primary-soft px-3 py-2.5 text-primary-on-soft">
                    <span className="min-w-0">
                      {t('permits.form.previous', {
                        no: previous.permit_no ?? `#${previous.id}`,
                        people: t('permits.detail.peopleCount', { count: previous.people_count }),
                        vehicles: t('permits.detail.vehicleCount', { count: previous.vehicle_count }),
                      })}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-11 md:h-8"
                      disabled={copyPrevious.isPending || copied}
                      onClick={() => copyPrevious.mutate(previous.id)}
                    >
                      {copied ? <Check className="me-1.5 h-4 w-4" aria-hidden /> : <Copy className="me-1.5 h-4 w-4" aria-hidden />}
                      {t(copyPrevious.isPending ? 'permits.form.copying' : copied ? 'permits.form.copied' : 'permits.form.copy')}
                    </Button>
                  </div>
                )}
              </Section>
            )}

            {shows('access') && (
              <Section title={t('permits.form.sections.access')}>
                <div className="flex flex-col gap-2">
                  <div>
                    <span className="text-xs font-medium text-foreground">{t('permits.form.accessAreas')}</span>
                    <p className="text-xs text-muted-foreground">{t('permits.form.accessAreasHelp')}</p>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-5">
                    {(['al_wathba_1', 'al_wathba_2'] as const).flatMap((location) =>
                      LOCATION_ZONES.map((zone) =>
                        zoneButton(
                          accessAreas[location].includes(zone),
                          zone === 'green' ? 'bg-success' : 'bg-destructive',
                          t('permits.access.pair', { location: t(`permits.location.${location}`), zone: t(`permits.zone.${zone}`) }),
                          () => toggleZone(location, zone),
                          `${location}-${zone}`,
                        ),
                      ),
                    )}
                    {zoneButton(accessAreas.work_residence, 'bg-info', t('permits.zone.work_residence'), () =>
                      setAccessAreas((current) => ({ ...current, work_residence: !current.work_residence })),
                    )}
                  </div>
                  {legacyLocationZones.length > 0 && (
                    <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                      {t('permits.form.legacyAccessWarning', {
                        zones: legacyLocationZones.map((zone) => t(`permits.zone.${zone}`)).join(', '),
                      })}
                    </p>
                  )}
                </div>
                <div className="grid gap-4 sm:grid-cols-[11rem_minmax(0,1fr)]">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-xs text-muted-foreground">{t('permits.form.startDate')}</span>
                    <input
                      type="date"
                      dir="ltr"
                      className={`${inputCls} tabular-nums`}
                      value={startDate}
                      onChange={(e) => setStartDate(e.target.value)}
                    />
                  </label>
                  <ValidityPicker value={validity} onChange={setValidity} />
                </div>
                {longEnd && (
                  <p aria-live="polite">
                    {t('permits.form.endsOn')} <strong className="font-semibold">{longEnd}</strong>
                  </p>
                )}
              </Section>
            )}

            {/* Hidden, not removed, on the other steps: it holds the queue of scans to read. */}
            <div hidden={!shows('people')}>
              <Section title={t('permits.form.sections.people')} count={listed.length}>
                <PeopleEditor rows={people} onRows={setPeople} pasted={pasted} onPasted={setPasted} />
              </Section>
            </div>

            <div hidden={!shows('vehicles')}>
              <Section title={t('permits.form.sections.vehicles')} count={listedVehicles.length}>
                <VehiclesEditor rows={vehicles} onRows={setVehicles} pasted={pastedVehicles} onPasted={setPastedVehicles} />
              </Section>
            </div>

            {shows('details') && (
              <Section title={t('permits.form.sections.details')}>
                <label className="flex flex-col gap-1.5">
                  <span className="text-xs text-muted-foreground">{t('permits.form.purpose')}</span>
                  <input className={inputCls} value={purpose} dir="auto" onChange={(e) => setPurpose(e.target.value)} />
                </label>
                {!isEdit && (
                  <>
                    <label className="flex flex-col gap-1.5">
                      <span className="text-xs text-muted-foreground">{t('permits.form.signingManager')}</span>
                      <select
                        className={inputCls}
                        value={managerId ?? ''}
                        onChange={(e) => setPickedManager(e.target.value ? Number(e.target.value) : null)}
                      >
                        <option value="">—</option>
                        {activeManagers.map((manager) => (
                          <option key={manager.id} value={manager.id}>
                            {(i18n.language.startsWith('ar') ? manager.name_ar || manager.name_en : manager.name_en || manager.name_ar)
                              ?? manager.title ?? String(manager.id)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <div className="flex flex-col gap-1.5">
                      <ToggleRow
                        checked={sendForApproval}
                        onChange={(next) => {
                          onDirty()
                          setSendForApproval(next)
                        }}
                        label={t('permits.form.sendForApproval')}
                        hint={t('permits.form.sendForApprovalHint')}
                      />
                      {/* Without a login account the letter silently stays a draft: say so first. */}
                      {sendForApproval && !canRoute && (
                        <p className="text-xs text-warning">{t('permits.form.sendForApprovalUnroutable')}</p>
                      )}
                    </div>
                    {/* Optional and last: the issued paper is rarely in hand at creation. */}
                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs text-muted-foreground">{t('permits.paper.formLabel')}</span>
                      <input
                        ref={fileRef}
                        type="file"
                        accept="application/pdf,image/*"
                        className="hidden"
                        onChange={(e) => setDocFile(e.target.files?.[0] ?? null)}
                      />
                      <button
                        type="button"
                        onClick={() => fileRef.current?.click()}
                        className="flex min-h-11 items-center gap-3 rounded-lg border border-dashed border-border-strong bg-surface px-3 py-2 text-start hover:border-ring hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Upload className="h-4 w-4 flex-none text-muted-foreground" aria-hidden />
                        <span className="min-w-0">
                          <span className="block truncate font-medium text-foreground">{docFile ? docFile.name : t('permits.paper.upload')}</span>
                          <span className="block text-xs text-muted-foreground">{t('permits.paper.uploadHelp')}</span>
                        </span>
                      </button>
                    </div>
                  </>
                )}
              </Section>
            )}
          </div>

          {(!stepped || isLastStep) && (
            <aside aria-label={t('permits.form.summary')} className="flex flex-col gap-3 rounded-xl border border-border bg-surface-raised p-4 max-lg:mt-6 lg:sticky lg:top-0">
              <h3 className="font-semibold">{t('permits.form.summary')}</h3>
              <dl className="flex flex-col gap-2.5">
                <SummaryRow label={t('permits.form.company')} value={company.trim() || '—'} />
                <SummaryRow label={t('permits.columns.ends')} value={longEnd ?? '—'} />
                <SummaryRow
                  label={t('permits.columns.people')}
                  value={t('permits.detail.peopleCount', { count: listed.length })}
                  warning={missingIds > 0 ? t('permits.missing.ids', { count: missingIds }) : undefined}
                />
                <SummaryRow
                  label={t('permits.columns.vehicles')}
                  value={t('permits.detail.vehicleCount', { count: listedVehicles.length })}
                  warning={missingLicences > 0 ? t('permits.missing.licences', { count: missingLicences }) : undefined}
                />
              </dl>
              {stillNeeded ?? (!isEdit && (
                <p className="text-muted-foreground">
                  {t(sendForApproval && canRoute ? 'permits.form.readySend' : 'permits.form.readyDraft')}
                </p>
              ))}
            </aside>
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3">
        {permit && (
          <DialogDescription className="me-auto basis-full text-sm leading-snug text-foreground sm:flex-1 max-md:min-w-0 max-md:[overflow-wrap:anywhere]">
            {onlyScans ? t('permits.form.editScansOnly') : permitEditNotice(t, permit)}
          </DialogDescription>
        )}
        {stepped && stepIndex > 0 ? (
          <Button type="button" variant="ghost" className={footerButtonCls} onClick={() => setStep(STEPS[stepIndex - 1])}>
            {t('permits.form.back')}
          </Button>
        ) : (
          <Button type="button" variant="ghost" className={footerButtonCls} disabled={mutation.isPending} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        )}
        {stepped && !isLastStep ? (
          <Button type="button" className={footerButtonCls} onClick={() => setStep(STEPS[stepIndex + 1])}>
            {t('permits.form.next')}
          </Button>
        ) : (
          <Button type="button" className={footerButtonCls} disabled={!canSave || mutation.isPending} onClick={() => mutation.mutate()}>
            {t(isEdit ? 'permits.form.save' : 'permits.form.create')}
          </Button>
        )}
      </div>
    </>
  )
}

function Section({ title, count, children }: { title: string; count?: number; children: React.ReactNode }): React.JSX.Element {
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-[0.95rem] font-semibold text-foreground">
        {title}
        {count ? <span className="ms-1.5 font-normal text-muted-foreground tabular-nums">({count})</span> : null}
      </h3>
      {children}
    </section>
  )
}

function SummaryRow({ label, value, warning }: { label: string; value: string; warning?: string }): React.JSX.Element {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-medium [overflow-wrap:anywhere]" dir="auto">{value}</dd>
      {warning && <dd className="text-xs text-warning">{warning}</dd>}
    </div>
  )
}
