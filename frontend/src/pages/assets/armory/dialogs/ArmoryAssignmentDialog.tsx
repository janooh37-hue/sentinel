import { useEffect, useId, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'

import { DialogBody, DialogFooter, DialogShell, FormAlert } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import type {
  ArmoryAssignmentLineInput, ArmoryAssignmentRead, ArmoryCustodyCreate, ArmoryItemRef, ArmoryKitLineRead, ArmoryKitRead,
  ArmoryPersonCandidateRead, ArmorySafeRead, ArmoryShiftIssueCreate,
} from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { isolateBidi } from '@/lib/useCapabilityCatalog'
import { normalizeDigits } from '@/lib/utils'
import { Ltr } from '../ArmoryLtr'
import { displayDate, orgDateIso, orgDateTimeInput, orgInputToInstant, useArmoryLocale } from '../armoryFormat'
import {
  armoryErrorMessage, invalidateArmoryQueries, isArmoryAccessError, useArmoryAccess, useArmoryItem, useArmoryItemDetails, useArmoryItems,
  useArmoryKits, useArmoryPeople, useArmoryShift, useCreateArmoryCustody, useCreateArmoryIssue,
} from '../armoryQueries'
import { armoryLink } from '../armoryUrl'
import { ArmoryArt } from '../items/ArmoryArt'
import { ArmoryPersonPicker } from './ArmoryPersonPicker'

type Mode = 'shift' | 'custody'
type HolderKind = 'person' | 'site'
type OffDutyReason = NonNullable<ArmoryShiftIssueCreate['off_duty_reason']>
const OFF_DUTY_REASONS: readonly OffDutyReason[] = ['cover', 'escort', 'training', 'other']

interface Pick { qty: string; serialId: number | null; batchId: number | null }
const EMPTY_PICK: Pick = { qty: '', serialId: null, batchId: null }

interface Props {
  open: boolean
  mode: Mode
  safeId: number | null
  safes: ArmorySafeRead[]
  onOpenChange(open: boolean): void
  onSaved(record: ArmoryAssignmentRead): void
  onCorrectQualification(employeeId: string): void
  resumeSignal: number
  returnFocusRef: React.RefObject<HTMLElement | null>
}

/**
 * Records a shift issue or a custody handover: one shared form. It records a
 * sign-out that is authorized elsewhere; it never authorizes release. The
 * draft lives in this component (outside the dialog content), so the shell can
 * suspend it with `open=false` while Guards corrects a qualification. The form
 * is keyed by the signed-in principal, so a change of account drops the draft.
 * A 401/403 on the form's reads or its write unmounts the form, so the chosen
 * person and the whole draft are dropped; only the error stays until the dialog closes.
 */
export function ArmoryAssignmentDialog(props: Props): React.JSX.Element | null {
  const { canEdit, principal, isLoading } = useArmoryAccess()
  const [denied, setDenied] = useState<unknown>(null)
  if (!canEdit || isLoading || principal === null) return null
  if (denied) return <DeniedDialog {...props} error={denied} onClose={() => { setDenied(null); props.onOpenChange(false) }} />
  return <AssignmentForm key={principal} {...props} onDenied={setDenied} />
}

function DeniedDialog({ open, mode, error, onClose, returnFocusRef }: Props & { error: unknown; onClose(): void }): React.JSX.Element {
  const { t } = useArmoryLocale()
  return <DialogShell open={open} onOpenChange={next => { if (!next) onClose() }} title={t(mode === 'shift' ? 'assets.armory.signout' : 'assets.armory.handover')}
    description={t('assets.armory.accessChanged')} returnFocusRef={returnFocusRef}>
    <DialogBody><p role="alert" className="text-sm text-destructive-text">{armoryErrorMessage(error)}</p></DialogBody>
    <DialogFooter><Button type="button" variant="secondary" className="min-h-11" onClick={onClose}>{t('assets.armory.cancel')}</Button></DialogFooter>
  </DialogShell>
}

function whole(raw: string): number | null {
  return /^\d{1,9}$/.test(raw.trim()) ? Number(raw.trim()) : null
}

/** Kit slots: a default line plus its alternative share one slot (right/left holster). */
interface Slot { key: number; options: ArmoryKitLineRead[]; role: ArmoryKitLineRead['role'] }
function kitSlots(kit: ArmoryKitRead | undefined): Slot[] {
  if (!kit) return []
  const slots: Slot[] = []
  for (const line of kit.lines) {
    if (line.role === 'alternative' && line.substitutes_item_id !== null) {
      const slot = slots.find(entry => entry.key === line.substitutes_item_id)
      if (slot) { slot.options.push(line); continue }
    }
    slots.push({ key: line.item.id, options: [line], role: line.role })
  }
  return slots
}

function AssignmentForm({ open, mode, safeId: initialSafeId, safes, onOpenChange, onSaved, onCorrectQualification, resumeSignal, returnFocusRef, onDenied }: Props & { onDenied(error: unknown): void }): React.JSX.Element {
  const { t, name } = useArmoryLocale()
  const { user } = useAuth()
  const client = useQueryClient()
  const id = useId()
  const searchRef = useRef<HTMLInputElement>(null)
  const [safeId, setSafeId] = useState<number | null>(initialSafeId)
  const [holderKind, setHolderKind] = useState<HolderKind>('person')
  const [siteSafeId, setSiteSafeId] = useState<number | null>(null)
  const [chosen, setChosen] = useState<ArmoryPersonCandidateRead | null>(null)
  const [kitChoice, setKitId] = useState<number | null>(null)
  const [picks, setPicks] = useState<Record<number, Pick>>({})
  const [slotChoice, setSlotChoice] = useState<Record<number, number>>({})
  const [offDuty, setOffDuty] = useState<OffDutyReason | ''>('')
  const [offDutyNote, setOffDutyNote] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [excessReason, setExcessReason] = useState('')
  const [dueDateInput, setDueDate] = useState<string | null>(null)
  const [dueTimeInput, setDueTime] = useState<string | null>(null)
  const [conditionNote, setConditionNote] = useState('')
  const [notice, setNotice] = useState('')
  const [dirty, setDirty] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const lastResume = useRef(resumeSignal)

  const kits = useArmoryKits()
  const items = useArmoryItems(safeId === null ? {} : { safe_id: safeId })
  const shift = useArmoryShift(safeId)
  const issue = useCreateArmoryIssue()
  const custody = useCreateArmoryCustody()
  const mutation = mode === 'shift' ? issue : custody
  const purpose = mode === 'shift' ? 'issue' : 'custody'
  // Eligibility is always read live for the chosen person (refreshed after a Guards correction).
  const live = useArmoryPeople({ purpose, q: chosen?.person.employee_id ?? '', ...(safeId !== null ? { safe_id: safeId } : {}), limit: 50 }, open && chosen !== null && (purpose !== 'issue' || safeId !== null))
  const deniedRead = [live.error, kits.error, items.error, shift.error].find(isArmoryAccessError)
  useEffect(() => { if (deniedRead) onDenied(deniedRead) }, [deniedRead, onDenied])
  const person = (chosen && live.data?.find(row => row.person.employee_id === chosen.person.employee_id)) ?? chosen

  // The approved form opens on the rifle kit; serials are never pre-selected.
  const kitId = kitChoice ?? (kits.data?.find(entry => entry.code === 'rifle') ?? kits.data?.[0])?.id ?? null
  const kit = kits.data?.find(entry => entry.id === kitId)
  const firearm = kit?.firearm_item ?? null
  const slots = kitSlots(kit)
  const safe = safes.find(entry => entry.id === safeId) ?? null
  const isSite = mode === 'custody' && holderKind === 'site'
  const needsPerson = !isSite || firearm !== null
  const self = person !== null && person.person.employee_id === user?.employee_id
  const noCourse = firearm !== null && person !== null && person.course_round === null
  const held = firearm !== null ? person?.open_firearm ?? null : null
  const blocked = self || noCourse || held !== null
  const isOffDuty = mode === 'shift' && person !== null && !person.on_duty_here
  const requiresAck = firearm !== null && person !== null && !noCourse && held === null && (person.licence_status === 'missing' || person.licence_status === 'expired')
  const window = shift.data?.window ?? null
  // Organization clock from the server read: no browser clock in validation.
  const nowAt = shift.data ? Date.parse(shift.data.attention.now_at) : NaN
  const today = shift.data ? orgDateIso(shift.data.attention.now_at, window?.time_zone) : null
  const expiringDays = firearm !== null && today && person?.licence_status === 'expiring' && person.licence_expires_on
    ? Math.round((Date.parse(person.licence_expires_on) - Date.parse(today)) / 86_400_000) : null
  const dueDefault = mode === 'shift' && window ? orgDateTimeInput(window.ends_at, window.time_zone) : ''
  const dueDate = dueDateInput ?? dueDefault.slice(0, 10)
  const dueTimeText = dueTimeInput ?? dueDefault.slice(11)

  useEffect(() => {
    if (lastResume.current === resumeSignal) return
    lastResume.current = resumeSignal
    setAcknowledged(false)
    setNotice(t('assets.armory.eligibilityRefreshed'))
    void invalidateArmoryQueries(client)
  }, [client, resumeSignal, t])

  // An in-flight write must stay pending: resetting it would re-enable Save for a duplicate record.
  function touch() { setDirty(true); if (!mutation.isPending) mutation.reset() }
  function available(itemId: number): number {
    const item = items.data?.find(entry => entry.id === itemId)
    return item?.stock.find(row => row.safe.id === safeId)?.available_qty ?? 0
  }
  function pick(itemId: number): Pick { return picks[itemId] ?? EMPTY_PICK }
  function setPick(itemId: number, patch: Partial<Pick>) {
    touch()
    setPicks(previous => ({ ...previous, [itemId]: { ...(previous[itemId] ?? EMPTY_PICK), ...patch } }))
  }
  function chooseSafe(next: number | null) {
    touch()
    const hadSelections = Object.values(picks).some(entry => entry.serialId !== null || entry.batchId !== null)
    setSafeId(next)
    setPicks(previous => Object.fromEntries(Object.entries(previous).map(([key, value]) => [key, { ...value, serialId: null, batchId: null }])))
    setNotice(hadSelections ? t('assets.armory.assignment.safeChanged') : '')
  }
  function chooseKit(next: number) {
    touch()
    setKitId(next)
    setPicks({})
    setSlotChoice({})
    setAcknowledged(false)
    setExcessReason('')
  }
  function choosePerson(next: ArmoryPersonCandidateRead | null) {
    touch()
    setChosen(next)
    setAcknowledged(false)
    setOffDuty('')
    setOffDutyNote('')
  }

  const chosenSlots = slots.map(slot => {
    const itemId = slotChoice[slot.key] ?? slot.options[0].item.id
    return { slot, line: slot.options.find(option => option.item.id === itemId) ?? slot.options[0] }
  })
  const qtyOf = (line: ArmoryKitLineRead) => whole(picks[line.item.id]?.qty ?? (line.role === 'optional' ? '0' : String(line.default_qty)))
  const expirySlots = chosenSlots.filter(({ line }) => line.item.kind === 'expiry')
  const batchDetails = useArmoryItemDetails(expirySlots.map(({ line }) => line.item.id), safeId)
  // A serial taken meanwhile leaves the refreshed list but stays picked: Save waits until it is replaced.
  const serialItems = [...(firearm ? [firearm] : []), ...chosenSlots.map(({ line }) => line.item).filter(entry => entry.kind === 'serial' || entry.kind === 'firearm')]
  const serialDetails = useArmoryItemDetails(serialItems.map(entry => entry.id), safeId)
  // A write awaits its own refresh, which already shows what it issues as out of the safe: no complaints while it saves.
  const saving = mutation.isPending || mutation.isSuccess
  const goneSerial = saving ? undefined : serialItems.find((entry, index) => {
    const serialId = pick(entry.id).serialId
    const detail = serialDetails[index]
    return serialId !== null && detail !== undefined && !detail.serials.some(row => row.id === serialId && row.state === 'in_safe' && row.safe?.id === safeId)
  })
  // The units a line asks for; null = malformed input that blocks Save. A batch
  // line counts only with a chosen batch, and its field shows a blank as 0.
  function counted(line: ArmoryKitLineRead): number | null {
    if (line.item.kind === 'expiry') {
      const value = pick(line.item.id)
      return value.batchId === null ? 0 : whole(value.qty || '0')
    }
    return line.item.kind === 'quantity' || line.item.kind === 'ammunition' ? qtyOf(line) : 0
  }
  /** Issuable units: the chosen unexpired batch for expiry lines, the safe's available stock otherwise. */
  function limit(line: ArmoryKitLineRead): number {
    if (line.item.kind !== 'expiry') return available(line.item.id)
    const detail = batchDetails[expirySlots.findIndex(entry => entry.line.item.id === line.item.id)]
    const batchId = pick(line.item.id).batchId
    return detail?.batches.find(row => row.batch.id === batchId && row.safe.id === safeId && row.status !== 'expired')?.on_hand ?? 0
  }
  const lines: ArmoryAssignmentLineInput[] = []
  if (firearm && pick(firearm.id).serialId !== null) lines.push({ item_id: firearm.id, qty: 1, serial_id: pick(firearm.id).serialId })
  for (const { line } of chosenSlots) {
    const kind = line.item.kind
    const value = pick(line.item.id)
    const qty = counted(line) ?? 0
    if (kind === 'firearm' || kind === 'serial') {
      if (value.serialId !== null) lines.push({ item_id: line.item.id, qty: 1, serial_id: value.serialId })
    } else if (kind === 'expiry') {
      if (value.batchId !== null && qty > 0) lines.push({ item_id: line.item.id, qty, batch_id: value.batchId })
    } else if (qty > 0) {
      lines.push({ item_id: line.item.id, qty })
    }
  }
  const overStock = saving ? undefined : chosenSlots.find(({ line }) => (counted(line) ?? 0) > limit(line))
  const badQty = chosenSlots.find(({ line }) => counted(line) === null)
  const excess = firearm !== null && chosenSlots.some(({ line }) => line.item.kind === 'ammunition' && (qtyOf(line) ?? 0) > line.default_qty)
  const dueInstant = mode === 'shift' && /^([01]\d|2[0-3]):[0-5]\d$/.test(dueTimeText) ? orgInputToInstant(`${dueDate}T${dueTimeText}`, window?.time_zone) : null
  const dueTime = dueInstant ? Date.parse(dueInstant) : NaN

  const reason = (() => {
    if (safeId === null) return t('assets.armory.chooseSafeForAction')
    if (!kit) return t('assets.armory.assignment.chooseKit')
    if (isSite && siteSafeId === null) return t('assets.armory.chooseSite')
    if (needsPerson && !person) return t('assets.armory.chooseGuard')
    if (self) return t('assets.armory.errors.selfIssue')
    if (noCourse) return t('assets.armory.noCourse')
    if (held) return heldText()
    if (isOffDuty && !offDuty) return t('assets.armory.needReason')
    if (isOffDuty && offDuty === 'other' && offDutyNote.trim().length < 3) return t('assets.armory.needReasonDetail')
    if (requiresAck && !acknowledged) return t('assets.armory.needAck')
    if (firearm && pick(firearm.id).serialId === null) return t('assets.armory.needSerial')
    if (goneSerial) return t('assets.armory.assignment.serialGone', { item: isolateBidi(name(goneSerial)) })
    if (badQty) return t('assets.armory.needStockQuantity')
    if (overStock) return t('assets.armory.onlyLeft', { count: limit(overStock.line) })
    if (excess && excessReason.trim().length < 3) return t('assets.armory.needExcess')
    if (!lines.length) return t('assets.armory.needEquipment')
    if (mode === 'shift') {
      if (!Number.isFinite(dueTime) || !(dueTime > nowAt)) return t('assets.armory.needDue')
      if (window && dueTime > Date.parse(window.next_ends_at)) return t('assets.armory.dueCap')
    }
    return ''
  })()

  function heldText(): string {
    if (!held) return ''
    // Isolate both values: a digit-leading serial reorders inside an Arabic sentence.
    return t(held.assignment_kind === 'shift' ? 'assets.armory.shiftFirst' : 'assets.armory.custodyFirst', { item: isolateBidi(name(held.item)), serial: `\u2066${held.serial_code}\u2069` })
  }

  function submit(event: React.SyntheticEvent) {
    event.preventDefault()
    if (reason || mutation.isPending || safeId === null || !kit) return
    const common = {
      safe_id: safeId, kit_id: kit.id, lines,
      excess_rounds_reason: excess ? excessReason.trim() : null,
      licence_warning_acknowledged: requiresAck && acknowledged,
    }
    const done = (record: ArmoryAssignmentRead) => { setDirty(false); onSaved(record) }
    const denyWrite = (error: Error) => { if (isArmoryAccessError(error)) onDenied(error) }
    if (mode === 'shift') {
      const body: ArmoryShiftIssueCreate = {
        ...common, employee_id: person!.person.employee_id, due_at: dueInstant,
        off_duty_reason: isOffDuty ? offDuty as OffDutyReason : null,
        off_duty_note: isOffDuty && offDutyNote.trim() ? offDutyNote.trim() : null,
      }
      issue.mutate(body, { onSuccess: done, onError: denyWrite })
    } else {
      const body: ArmoryCustodyCreate = {
        ...common, holder_kind: holderKind,
        holder_employee_id: isSite ? null : person!.person.employee_id,
        holder_safe_id: isSite ? siteSafeId : null,
        supervisor_employee_id: isSite && firearm ? person!.person.employee_id : null,
        condition_note: conditionNote.trim() || null,
      }
      custody.mutate(body, { onSuccess: done, onError: denyWrite })
    }
  }

  function requestClose(next: boolean) {
    if (next) return onOpenChange(true)
    if (dirty && !mutation.isPending) setConfirmDiscard(true)
    else onOpenChange(false)
  }

  const title = t(mode === 'shift' ? 'assets.armory.signout' : 'assets.armory.handover')
  const actor = user ? name({ name_en: user.name_en || user.email, name_ar: user.name_ar }) : ''
  const description = [safe ? name(safe) : t('assets.armory.chooseSafe'), `${t('assets.armory.actor')}: ${actor}`].join(' · ')
  const personLabel = t(isSite ? 'assets.armory.siteSupervisor' : 'assets.armory.guard')
  const errorText = mutation.error ? armoryErrorMessage(mutation.error) : null

  return <>
    <DialogShell open={open && !confirmDiscard} onOpenChange={requestClose} title={title} description={description} size="xl" busy={mutation.isPending} returnFocusRef={returnFocusRef}
      onOpenAutoFocus={event => { if (!person && searchRef.current) { event.preventDefault(); searchRef.current.focus() } }}>
      <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col" aria-describedby={`${id}-reason`}>
        <DialogBody>
          {notice && <p role="status" className="rounded-md bg-surface-tinted px-3 py-2 text-sm">{notice}</p>}
          <fieldset disabled={mutation.isPending} className="flex min-w-0 flex-col gap-3.5">
          <label className="flex flex-col gap-1.5 text-sm font-semibold">{t('assets.armory.safe')}
            <select className="min-h-11 rounded-md border border-border bg-surface px-3 font-normal" value={safeId ?? ''} disabled={mutation.isPending}
              onChange={event => chooseSafe(event.target.value ? Number(event.target.value) : null)}>
              <option value="">{t('assets.armory.chooseSafe')}</option>
              {safes.map(entry => <option key={entry.id} value={entry.id}>{name(entry)}</option>)}
            </select>
          </label>
          {mode === 'custody' && <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-semibold">{t('assets.armory.custodyKind')}</legend>
            <div className="flex flex-wrap gap-4">
              {(['person', 'site'] as const).map(kind => <label key={kind} className="flex min-h-11 items-center gap-2 text-sm">
                <input type="radio" name={`${id}-holder`} checked={holderKind === kind} onChange={() => { setHolderKind(kind); choosePerson(null) }} />
                {t(kind === 'person' ? 'assets.armory.person' : 'assets.armory.siteKind')}
              </label>)}
            </div>
            {isSite && <label className="flex flex-col gap-1.5 text-sm font-semibold">{t('assets.armory.siteKind')}
              <select className="min-h-11 rounded-md border border-border bg-surface px-3 font-normal" value={siteSafeId ?? ''}
                onChange={event => { touch(); setSiteSafeId(event.target.value ? Number(event.target.value) : null) }}>
                <option value="">{t('assets.armory.chooseSite')}</option>
                {safes.map(entry => <option key={entry.id} value={entry.id}>{name(entry.vehicle_site ?? entry)}</option>)}
              </select>
            </label>}
          </fieldset>}

          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-semibold">{t('assets.armory.kit')}</legend>
            {kits.isError && <p role="alert" className="text-sm text-destructive-text">{t('assets.armory.loadFailed')}</p>}
            <div className="flex flex-wrap gap-2">
              {kits.data?.map(entry => <label key={entry.id} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border px-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary-soft">
                <input type="radio" name={`${id}-kit`} checked={kitId === entry.id} onChange={() => chooseKit(entry.id)} />
                {name(entry)}
              </label>)}
            </div>
          </fieldset>

          {needsPerson && <div className="flex flex-col gap-2">
            {isSite && <p className="text-xs text-muted-foreground">{t('assets.armory.supervisorHint')}</p>}
            <ArmoryPersonPicker purpose={purpose} safeId={safeId} label={personLabel} value={person} onChange={choosePerson} inputRef={searchRef}
              excludeIds={user?.employee_id ? [user.employee_id] : []} disabled={mutation.isPending || (purpose === 'issue' && safeId === null)}
              describeSelected={candidate => mode === 'shift' && candidate.on_duty_here ? <p className="text-xs text-muted-foreground">{t('assets.armory.onDutyHere')}</p> : null} onDenied={onDenied} />
          </div>}

          {person && needsPerson && <div className="flex flex-col gap-2" aria-live="polite">
            {self && <Warning>{t('assets.armory.errors.selfIssue')}</Warning>}
            {noCourse && <Warning>
              <p className="font-semibold">{t('assets.armory.noCourse')}</p>
              <Button type="button" variant="secondary" className="mt-2 min-h-11" onClick={() => onCorrectQualification(person.person.employee_id)}>{t('assets.armory.assignment.recordCourse')}</Button>
            </Warning>}
            {held && <Warning>
              <p className="font-semibold">{heldText()}</p>
              <Link className="mt-1 inline-flex min-h-11 items-center text-sm font-medium text-primary-text underline underline-offset-2"
                to={held.assignment_kind === 'shift' ? armoryLink('shift', { issue: held.assignment_id }) : armoryLink('custody', { custody: held.assignment_id })}>
                {t('assets.armory.viewRecord')}
              </Link>
            </Warning>}
            {isOffDuty && !blocked && <Warning>
              <p className="font-semibold">{t('assets.armory.offDuty')}</p>
              <label className="mt-2 flex flex-col gap-1.5 text-sm font-semibold">{t('assets.armory.offDutyReason')}
                <select className="min-h-11 rounded-md border border-border bg-surface px-3 font-normal" value={offDuty} onChange={event => { touch(); setOffDuty(event.target.value as OffDutyReason | '') }}>
                  <option value="">{t('assets.armory.chooseReason')}</option>
                  {OFF_DUTY_REASONS.map(value => <option key={value} value={value}>{t(`assets.armory.${value}`)}</option>)}
                </select>
              </label>
              {offDuty === 'other' && <label className="mt-2 flex flex-col gap-1.5 text-sm font-semibold">{t('assets.armory.reasonDetail')}
                <Textarea dir="auto" maxLength={160} value={offDutyNote} onChange={event => { touch(); setOffDutyNote(event.target.value) }} />
              </label>}
            </Warning>}
            {expiringDays !== null && !blocked && <Warning>
              <p className="font-semibold">{t('assets.armory.licenceExpiringWarning', { count: Math.max(0, expiringDays) })} <Ltr>{displayDate(person.licence_expires_on ?? '')}</Ltr></p>
            </Warning>}
            {requiresAck && <Warning>
              <p className="font-semibold">{t(person.licence_status === 'expired' ? 'assets.armory.licenceExpiredWarning' : 'assets.armory.licenceMissingWarning')}</p>
              <p className="mt-1 text-sm">{t('assets.armory.releaseNotAuthorized')}</p>
              <label className="mt-2 flex min-h-11 items-start gap-2 text-sm">
                <input type="checkbox" className="mt-1" checked={acknowledged} onChange={event => { touch(); setAcknowledged(event.target.checked) }} />
                <span>{t('assets.armory.licenceAcknowledge')}</span>
              </label>
              <Button type="button" variant="secondary" className="mt-1 min-h-11" onClick={() => onCorrectQualification(person.person.employee_id)}>
                {t(person.licence_status === 'missing' ? 'assets.armory.addLicenceNow' : 'assets.armory.updateLicenceNow')}
              </Button>
            </Warning>}
          </div>}

          {kit && safeId !== null && <section className="flex flex-col gap-1" aria-labelledby={`${id}-contents`}>
            <h3 id={`${id}-contents`} className="text-sm font-semibold">{t(firearm ? 'assets.armory.options' : 'assets.armory.extras')}</h3>
            {items.isError && <p role="alert" className="text-sm text-destructive-text">{t('assets.armory.loadFailed')}</p>}
            {firearm && <LineRow item={firearm}>
              <SerialSelect itemId={firearm.id} safeId={safeId} label={t('assets.armory.serialNumber')} required value={pick(firearm.id).serialId} onChange={serialId => setPick(firearm.id, { serialId })} onDenied={onDenied} saving={saving} />
            </LineRow>}
            {chosenSlots.map(({ slot, line }) => <LineRow key={slot.key} item={line.item}>
              {slot.options.length > 1 && <fieldset className="flex flex-wrap gap-3">
                <legend className="sr-only">{t('assets.armory.holster')}</legend>
                {slot.options.map(option => <label key={option.item.id} className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="radio" name={`${id}-slot-${slot.key}`} checked={line.item.id === option.item.id} onChange={() => {
                    touch()
                    setSlotChoice(previous => ({ ...previous, [slot.key]: option.item.id }))
                    setPicks(previous => ({ ...previous, [option.item.id]: previous[line.item.id] ?? EMPTY_PICK }))
                  }} />
                  {name(option.item)}
                </label>)}
              </fieldset>}
              {line.item.kind === 'serial' || line.item.kind === 'firearm'
                ? <SerialSelect itemId={line.item.id} safeId={safeId} label={t('assets.armory.serialNumber')} value={pick(line.item.id).serialId} onChange={serialId => setPick(line.item.id, { serialId })} onDenied={onDenied} saving={saving} />
                : line.item.kind === 'expiry'
                  ? <BatchSelect itemId={line.item.id} safeId={safeId} value={pick(line.item.id)} onChange={patch => setPick(line.item.id, patch)} itemName={name(line.item)} onDenied={onDenied} saving={saving} />
                  : <Quantity itemName={name(line.item)} saving={saving} value={picks[line.item.id]?.qty ?? (line.role === 'optional' ? '0' : String(line.default_qty))}
                    max={available(line.item.id)} onChange={qty => setPick(line.item.id, { qty })} />}
            </LineRow>)}
          </section>}

          {excess && <label className="flex flex-col gap-1.5 text-sm font-semibold">{t('assets.armory.excessRounds')}
            <Textarea dir="auto" maxLength={160} value={excessReason} onChange={event => { touch(); setExcessReason(event.target.value) }} />
          </label>}

          {mode === 'shift' && <fieldset className="flex flex-col gap-1.5">
            <legend className="text-sm font-semibold">{t('assets.armory.dueBack')}</legend>
            <div className="flex flex-wrap gap-3">
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">{t('assets.armory.date')}
                <Input type="date" dir="ltr" className="min-h-11 w-fit font-mono" value={dueDate} onChange={event => { touch(); setDueDate(event.target.value) }} />
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">{t('assets.armory.dueTime')}
                <Input type="text" inputMode="numeric" dir="ltr" maxLength={5} placeholder="18:00" className="min-h-11 w-24 font-mono" value={dueTimeText}
                  onChange={event => { touch(); setDueTime(normalizeDigits(event.target.value)) }} />
              </label>
            </div>
            <span className="text-xs text-muted-foreground">{t('assets.armory.dueDefault')} {t('assets.armory.date24Hint')} {t('assets.armory.dueCap')}</span>
          </fieldset>}
          {mode === 'custody' && <label className="flex flex-col gap-1.5 text-sm font-semibold">{t('assets.armory.conditionNote')}
            <Textarea dir="auto" maxLength={500} value={conditionNote} onChange={event => { touch(); setConditionNote(event.target.value) }} />
          </label>}
          </fieldset>
          <FormAlert id={`${id}-error`} message={errorText} />
        </DialogBody>
        <DialogFooter>
          <p id={`${id}-reason`} role="status" className="me-auto text-xs text-muted-foreground">{reason}</p>
          <Button type="button" variant="secondary" className="min-h-11" disabled={mutation.isPending} onClick={() => requestClose(false)}>{t('assets.armory.cancel')}</Button>
          <Button type="submit" className="min-h-11" disabled={!!reason || mutation.isPending} aria-describedby={`${id}-reason`}>{title}</Button>
        </DialogFooter>
      </form>
    </DialogShell>
    <ConfirmDialog open={open && confirmDiscard} onOpenChange={next => { if (!next) setConfirmDiscard(false) }}
      title={t('assets.armory.assignment.discardDraft')} confirmLabel={t('assets.armory.discard')} destructive
      onConfirm={() => { setConfirmDiscard(false); onOpenChange(false) }} />
  </>
}

function Warning({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <div className="rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-sm">{children}</div>
}

function LineRow({ item, children }: { item: ArmoryItemRef; children: React.ReactNode }): React.JSX.Element {
  const { name } = useArmoryLocale()
  return <div className="grid grid-cols-[40px_minmax(0,1fr)] items-start gap-x-3 gap-y-2 border-t border-hairline py-3 sm:grid-cols-[40px_minmax(140px,220px)_minmax(0,1fr)]">
    <ArmoryArt drawing={item.drawing} className="h-10 w-10" />
    <span className="pt-2 text-sm font-semibold">{name(item)}</span>
    <div className="col-span-full flex min-w-0 flex-col gap-2 sm:col-span-1">{children}</div>
  </div>
}

/** One item's detail for a line selector; a 401/403 drops the whole draft, like the form's other reads. */
function useLineDetail(itemId: number, safeId: number, onDenied: (error: unknown) => void) {
  const detail = useArmoryItem(itemId, safeId)
  const denied = isArmoryAccessError(detail.error) ? detail.error : null
  useEffect(() => { if (denied) onDenied(denied) }, [denied, onDenied])
  return detail
}

/**
 * Available serials of one item in the chosen safe; never pre-selected. A picked
 * serial that left the list stays shown (disabled) so the operator can replace or clear it.
 */
function SerialSelect({ itemId, safeId, label, value, onChange, onDenied, saving, required = false }: { itemId: number; safeId: number; label: string; value: number | null; onChange(serialId: number | null): void; onDenied(error: unknown): void; saving: boolean; required?: boolean }): React.JSX.Element {
  const { t } = useArmoryLocale()
  const detail = useLineDetail(itemId, safeId, onDenied)
  const id = useId()
  const serials = (detail.data?.serials ?? []).filter(serial => serial.state === 'in_safe' && serial.safe?.id === safeId)
  const retained = detail.data && value !== null && !serials.some(serial => serial.id === value) ? detail.data.serials.find(serial => serial.id === value) ?? { serial_code: null } : null
  if (detail.isError) return <p role="alert" className="text-sm text-destructive-text">{t('assets.armory.loadFailed')}</p>
  return <label htmlFor={id} className="flex flex-col gap-1 text-xs text-muted-foreground">{label}
    <select id={id} className="min-h-11 rounded-md border border-border bg-surface px-3 font-mono text-sm text-foreground" value={value ?? ''}
      disabled={!detail.data || (serials.length === 0 && !retained)} onChange={event => onChange(event.target.value ? Number(event.target.value) : null)}>
      <option value="">{detail.isPending ? t('assets.armory.loadingText') : serials.length || retained ? t(required ? 'assets.armory.chooseSerial' : 'assets.armory.none') : t('assets.armory.unavailableSerials')}</option>
      {retained && <option value={value ?? ''} disabled>{[retained.serial_code && `\u2066${retained.serial_code}\u2069`, !saving && t('assets.armory.assignment.noLongerAvailable')].filter(Boolean).join(' · ')}</option>}
      {serials.map(serial => <option key={serial.id} value={serial.id}>{`\u2066${serial.serial_code}\u2069`}</option>)}
    </select>
  </label>
}

/**
 * Explicit unexpired batch with stock in the chosen safe, plus a bounded quantity.
 * A picked batch that left the list stays shown (disabled) so the operator can replace or clear it.
 */
function BatchSelect({ itemId, safeId, value, onChange, onDenied, saving, itemName }: { itemId: number; safeId: number; value: Pick; onChange(patch: Partial<Pick>): void; onDenied(error: unknown): void; saving: boolean; itemName: string }): React.JSX.Element {
  const { t } = useArmoryLocale()
  const detail = useLineDetail(itemId, safeId, onDenied)
  const id = useId()
  const batches = (detail.data?.batches ?? []).filter(row => row.safe.id === safeId && row.status !== 'expired' && row.on_hand > 0)
  const chosen = batches.find(row => row.batch.id === value.batchId)
  const retained = detail.data && value.batchId !== null && !chosen
    ? detail.data.batches.find(row => row.batch.id === value.batchId && row.safe.id === safeId)?.batch ?? { batch_ref: null, expires_on: null }
    : null
  const label = (batch: { batch_ref: string | null; expires_on: string | null }) =>
    [batch.batch_ref && `\u2066${batch.batch_ref}\u2069`, batch.expires_on && `\u2066${displayDate(batch.expires_on)}\u2069`].filter(Boolean).join(' · ')
  return <div className="flex flex-wrap items-end gap-3">
    <label htmlFor={id} className="flex flex-col gap-1 text-xs text-muted-foreground">{t('assets.armory.batchNumber')}
      <select id={id} className="min-h-11 rounded-md border border-border bg-surface px-3 font-mono text-sm text-foreground" value={value.batchId ?? ''}
        disabled={batches.length === 0 && !retained} onChange={event => onChange({ batchId: event.target.value ? Number(event.target.value) : null })}>
        <option value="">{batches.length || retained ? t('assets.armory.none') : t('assets.armory.assignment.noBatches')}</option>
        {retained && <option value={value.batchId ?? ''} disabled>{[label(retained), !saving && t('assets.armory.assignment.batchNoLongerAvailable')].filter(Boolean).join(' · ')}</option>}
        {batches.map(row => <option key={row.batch.id} value={row.batch.id}>{label(row.batch)}</option>)}
      </select>
    </label>
    {(chosen || (saving && retained)) && <Quantity itemName={itemName} saving={saving} value={value.qty || '0'} max={chosen?.on_hand ?? 0} onChange={qty => onChange({ qty })} />}
  </div>
}

function Quantity({ itemName, saving, value, max, onChange }: { itemName: string; saving: boolean; value: string; max: number; onChange(qty: string): void }): React.JSX.Element {
  const { t } = useArmoryLocale()
  const n = whole(value)
  const over = !saving && n !== null && n > max
  const step = (delta: number) => onChange(String(Math.max(0, Math.min(max, (n ?? 0) + delta))))
  return <div className="flex flex-col gap-1">
    <div className="flex w-fit items-center rounded-md border border-border">
      <Button type="button" variant="ghost" className="min-h-11 min-w-11" aria-label={t('assets.armory.decrease', { item: itemName })} disabled={(n ?? 0) <= 0} onClick={() => step(-1)}>−</Button>
      <Input type="text" inputMode="numeric" dir="ltr" aria-label={`${t('assets.armory.quantity')}: ${itemName}`} aria-invalid={over || n === null}
        className="min-h-11 w-16 border-0 px-1 text-center tabular-nums shadow-none" value={value} onChange={event => onChange(normalizeDigits(event.target.value))} />
      <Button type="button" variant="ghost" className="min-h-11 min-w-11" aria-label={t('assets.armory.increase', { item: itemName })} disabled={(n ?? 0) >= max} onClick={() => step(1)}>+</Button>
    </div>
    {over && <p role="status" className="text-xs text-warning">{t('assets.armory.onlyLeft', { count: max })}</p>}
  </div>
}
