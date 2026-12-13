/**
 * PermitFormDialog — issue a new permit or edit an existing one's header.
 *
 * On create it also accepts an initial list of people (rows can be added /
 * removed inline); on edit the people list is managed from the detail dialog,
 * so this form only edits the header fields.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Trash2, Plus, Upload, Car, ScanLine, Check } from 'lucide-react'
import { toast } from '@/lib/toast'

import {
  api,
  apiErrorMessage,
  type PermitAccessAreas,
  type PermitCreate,
  type PermitLocationZone,
  type PermitPersonCreate,
  type PermitRead,
  type PermitVehicleCreate,
} from '@/lib/api'
import {
  DialogRoot,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
// Generic labelled switch — same control the notify surfaces use.
import { NotifyEmployeeToggle as ToggleRow } from '@/components/notify/NotifyEmployeeToggle'
import { todayISO } from './permitUtils'
import { permitEditNotice, reportPermitEdit } from './permitEdit'
import { EMIRATES } from './emirates'

type Validity = { value: number; unit: 'day' | 'week' | 'month' | 'year' }
const PRESETS: Array<{ label: string; value: number; unit: Validity['unit'] }> = [
  { label: 'oneDay', value: 1, unit: 'day' },
  { label: 'oneWeek', value: 1, unit: 'week' },
  { label: 'oneMonth', value: 1, unit: 'month' },
  { label: 'sixMonths', value: 6, unit: 'month' },
  { label: 'oneYear', value: 1, unit: 'year' },
]
const LOCATION_ZONES: PermitLocationZone[] = ['green', 'red']
type FormAccessAreas = Required<PermitAccessAreas>
const EMPTY_ACCESS_AREAS: FormAccessAreas = {
  al_wathba_1: [],
  al_wathba_2: [],
  work_residence: false,
}
const inputCls =
  'h-9 rounded-md border border-input bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-w-0 max-md:max-w-full'
const footerButtonCls = 'max-md:h-auto max-md:min-h-11 max-md:max-w-full max-md:whitespace-normal max-md:py-2 max-md:leading-snug'

interface Props {
  open: boolean
  /** When set, the dialog edits this permit's header instead of creating one. */
  permit?: PermitRead | null
  onOpenChange: (open: boolean) => void
  onSaved: (permit: PermitRead) => void
}

interface PersonRow extends PermitPersonCreate {
  key: string
}
interface VehicleRow extends PermitVehicleCreate {
  key: string
}

let rowSeq = 0
const newRow = (): PersonRow => ({ key: `r${rowSeq++}`, name: '', uae_id: '', role: '' })
const newVehicleRow = (): VehicleRow => ({ key: `v${rowSeq++}`, plate_no: '' })

export function PermitFormDialog({ open, permit, onOpenChange, onSaved }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const isEdit = Boolean(permit)

  const [company, setCompany] = useState('')
  const [accessAreas, setAccessAreas] = useState<FormAccessAreas>(EMPTY_ACCESS_AREAS)
  const [startDate, setStartDate] = useState(todayISO())
  const [validity, setValidity] = useState<Validity>({ value: 1, unit: 'month' })
  const [customOpen, setCustomOpen] = useState(false)
  const [purpose, setPurpose] = useState('')
  const [notes, setNotes] = useState('')
  const [managerId, setManagerId] = useState<number | null>(null)
  // On by default: a new permit should reach its signing manager without a
  // second step. Turn it off to hold the letter as a draft.
  const [sendForApproval, setSendForApproval] = useState(true)
  const [people, setPeople] = useState<PersonRow[]>([])
  const [vehicles, setVehicles] = useState<VehicleRow[]>([])
  const [docFile, setDocFile] = useState<File | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  // Per-row scan files: key → File (held in refs to avoid re-renders on scan)
  const personScanFiles = useRef<Map<string, File>>(new Map())
  const vehicleScanFiles = useRef<Map<string, File>>(new Map())

  // Managers list (only needed in create mode; skip in edit)
  const { data: managers } = useQuery({
    queryKey: ['managers-list'],
    queryFn: () => api.listManagers(),
    enabled: !isEdit,
    staleTime: 60_000,
  })

  // Re-seed local state each time the dialog opens so a reopen starts clean
  // (create) or from the record's current values (edit).
  useEffect(() => {
    if (!open) return
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCompany(permit?.company ?? '')
    setStartDate(permit ? permit.start_date.slice(0, 10) : todayISO())
    const existingAccess = permit?.access_areas
    setAccessAreas(existingAccess
      ? {
          al_wathba_1: [...(existingAccess.al_wathba_1 ?? [])],
          al_wathba_2: [...(existingAccess.al_wathba_2 ?? [])],
          work_residence: existingAccess.work_residence,
        }
      : {
          ...EMPTY_ACCESS_AREAS,
          work_residence: permit?.zones.includes('work_residence') ?? false,
        })
    const hydratedValidity = permit?.validity ?? { value: 1, unit: 'month' }
    setValidity(hydratedValidity)
    setCustomOpen(!PRESETS.some((preset) =>
      preset.value === hydratedValidity.value && preset.unit === hydratedValidity.unit,
    ))
    setPurpose(permit?.purpose ?? '')
    setNotes(permit?.notes ?? '')
    setManagerId(permit?.manager_id ?? null)
    setSendForApproval(true)
    // A permit must authorize at least one person, so start create with one row.
    setPeople(isEdit ? [] : [newRow()])
    setVehicles([])
    setDocFile(null)
    personScanFiles.current.clear()
    vehicleScanFiles.current.clear()
  }, [open, permit, isEdit])

  const namedPeople = people.filter((p) => p.name.trim().length > 0)
  const peopleComplete = namedPeople.every((p) =>
    (p.uae_id ?? '').trim().length > 0 && (p.role ?? '').trim().length > 0,
  )
  const hasPerson = namedPeople.some((p) => (p.uae_id ?? '').trim().length > 0)
  const toggleLocationZone = (location: keyof Pick<FormAccessAreas, 'al_wathba_1' | 'al_wathba_2'>, zone: PermitLocationZone): void =>
    setAccessAreas((current) => ({
      ...current,
      [location]: current[location].includes(zone)
        ? current[location].filter((value) => value !== zone)
        : [...current[location], zone],
    }))
  const setWorkResidence = (value: boolean): void =>
    setAccessAreas((current) => ({ ...current, work_residence: value }))
  const hasAnyAccess =
    accessAreas.al_wathba_1.length > 0 ||
    accessAreas.al_wathba_2.length > 0 ||
    accessAreas.work_residence
  const hasLocationAccess = accessAreas.al_wathba_1.length > 0 || accessAreas.al_wathba_2.length > 0
  const legacyLocationZones: PermitLocationZone[] =
    permit && permit.access_areas == null
      ? LOCATION_ZONES.filter((zone) => permit.zones.includes(zone))
      : []
  const legacyNeedsLocation = legacyLocationZones.length > 0
  // The approval chain reaches the manager through his linked login account.
  const canRoute = Boolean(managers?.find((m) => m.id === managerId)?.user_id)
  const canSave =
    company.trim().length > 0 &&
    hasAnyAccess &&
    (!legacyNeedsLocation || hasLocationAccess) &&
    Number.isInteger(validity.value) &&
    validity.value > 0 &&
    (isEdit || (hasPerson && peopleComplete))

  const mutation = useMutation({
    mutationFn: async (): Promise<PermitRead> => {
      if (isEdit && permit) {
        return api.updatePermit(permit.id, {
          company: company.trim(),
          access_areas: accessAreas,
          start_date: startDate,
          validity,
          purpose: purpose.trim() || null,
          notes: notes.trim() || null,
        })
      }
      // Capture row order at submit time for index-based matching
      const submittedPeople = people.filter((p) => p.name.trim().length > 0)
      const submittedVehicles = vehicles.filter(
        (v) => (v.plate_no ?? '').trim().length > 0 || (v.make_model ?? '').trim().length > 0,
      )

      const body: PermitCreate = {
        company: company.trim(),
        access_areas: accessAreas,
        start_date: startDate,
        validity,
        purpose: purpose.trim() || null,
        notes: notes.trim() || null,
        manager_id: managerId,
        send_for_approval: sendForApproval,
        people: submittedPeople.map((p) => ({
          name: p.name.trim(),
          uae_id: (p.uae_id ?? '').trim(),
          nationality: p.nationality?.trim() || null,
          role: (p.role ?? '').trim(),
        })),
        vehicles: submittedVehicles.map((v) => ({
          plate_no: (v.plate_no ?? '').trim() || null,
          plate_emirate: v.plate_emirate?.trim() || null,
          make_model: v.make_model?.trim() || null,
          driver_name: v.driver_name?.trim() || null,
          colour: v.colour?.trim() || null,
          vehicle_type: v.vehicle_type?.trim() || null,
          plate_category: v.plate_category?.trim() || null,
          traffic_no: v.traffic_no?.trim() || null,
          reg_expiry: v.reg_expiry?.trim() || null,
        })),
      }
      let created = await api.createPermit(body)

      // Scan attachments are best-effort (the permit already exists) but a
      // failure must not be silent — count and warn once below.
      let failed = 0
      const attach = async (upload: () => Promise<PermitRead>): Promise<void> => {
        try {
          created = await upload()
        } catch {
          failed += 1
        }
      }

      // Attach the permit-paper scan once we have an id (mirrors existing pattern)
      if (docFile) await attach(() => api.uploadPermitDocument(created.id, docFile))

      // Attach per-person UAE ID scans by index order
      // created.people[] is in insertion order, matching submittedPeople order
      for (let i = 0; i < submittedPeople.length; i++) {
        const file = personScanFiles.current.get(submittedPeople[i].key)
        if (file && created.people[i]) await attach(() => api.uploadPersonDocument(created.id, created.people[i].id, file))
      }

      // Attach per-vehicle licence scans by index order
      for (let i = 0; i < submittedVehicles.length; i++) {
        const file = vehicleScanFiles.current.get(submittedVehicles[i].key)
        if (file && created.vehicles[i]) await attach(() => api.uploadVehicleDocument(created.id, created.vehicles[i].id, file))
      }

      if (failed > 0) toast.warning(t('permits.attachFailed', { count: failed }), { reference: created.permit_no ?? undefined })
      return created
    },
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: ['permits-list'] })
      void qc.invalidateQueries({ queryKey: ['permits-summary'] })
      // Create: the page owns the "issued" toast (it knows the new permit_no).
      if (permit) {
        void qc.invalidateQueries({ queryKey: ['permit', data.id] })
        void qc.invalidateQueries({ queryKey: ['books', 'permit'] })
        reportPermitEdit(t, permit, data)
      }
      onSaved(data)
      onOpenChange(false)
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })

  const patchRow = (key: string, patch: Partial<PersonRow>): void =>
    setPeople((rows) => rows.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  const patchVehicle = (key: string, patch: Partial<VehicleRow>): void =>
    setVehicles((rows) => rows.map((r) => (r.key === key ? { ...r, ...patch } : r)))

  const handleScanId = async (key: string, file: File): Promise<void> => {
    try {
      const result = await api.scanEmiratesId(file)
      personScanFiles.current.set(key, file)
      patchRow(key, {
        name: result.name ?? undefined,
        uae_id: result.uae_id ?? undefined,
        nationality: result.nationality ?? undefined,
      })
    } catch {
      // scan failure is non-fatal; user can fill in manually
      personScanFiles.current.set(key, file)
    }
  }

  const handleScanLicence = async (key: string, file: File): Promise<void> => {
    try {
      const result = await api.scanVehicleLicence(file)
      vehicleScanFiles.current.set(key, file)
      patchVehicle(key, {
        plate_no: result.plate_no ?? undefined,
        plate_emirate: result.plate_emirate ?? undefined,
        plate_category: result.plate_category ?? undefined,
        traffic_no: result.traffic_no ?? undefined,
        make_model: result.make_model ?? undefined,
        vehicle_type: result.vehicle_type ?? undefined,
        colour: result.colour ?? undefined,
        reg_expiry: result.reg_expiry ?? undefined,
        driver_name: result.driver_name ?? undefined,
      })
    } catch {
      vehicleScanFiles.current.set(key, file)
    }
  }

  const title = useMemo(
    () => (isEdit ? t('permits.form.editTitle') : t('permits.form.newTitle')),
    [isEdit, t],
  )

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl">
        <DialogHeader className="pe-12">
          <DialogTitle className="text-base">{title}</DialogTitle>
          {!permit && <DialogDescription>{t('permits.form.help')}</DialogDescription>}
        </DialogHeader>

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-4 py-4 text-sm max-md:min-w-0 max-md:px-3">
          {/* Company */}
          <label className="flex flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">{t('permits.form.company')}</span>
            <input
              className={inputCls}
              value={company}
              dir="auto"
              onChange={(e) => setCompany(e.target.value)}
              autoFocus
            />
          </label>

          {/* Structured access areas */}
          <div className="flex flex-col gap-2">
            <div>
              <span className="font-semibold">{t('permits.form.accessAreas')}</span>
              <p className="text-xs text-muted-foreground">{t('permits.form.accessAreasHelp')}</p>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {(['al_wathba_1', 'al_wathba_2'] as const).map((location) => (
                <div key={location} className="min-w-0">
                  <p className="mb-1.5 text-xs font-medium text-muted-foreground">{t(`permits.location.${location}`)}</p>
                  <div className="grid grid-cols-2 gap-2 max-md:grid-cols-[repeat(auto-fit,minmax(min(100%,11em),1fr))]">
                    {LOCATION_ZONES.map((zone) => {
                      const selected = accessAreas[location].includes(zone)
                      return (
                        <button
                          key={zone}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => toggleLocationZone(location, zone)}
                          className={`inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-start text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-w-0 max-md:justify-start md:min-h-9 ${
                            selected
                              ? 'border-primary bg-primary-soft text-primary'
                              : 'border-border text-muted-foreground hover:bg-surface-tinted'
                          }`}
                        >
                          <span
                            className={`h-2.5 w-2.5 rounded-full max-md:shrink-0 ${zone === 'green' ? 'bg-success' : 'bg-destructive'}`}
                            aria-hidden
                          />
                          <span className="max-md:min-w-0 max-md:[overflow-wrap:anywhere]">
                            {t('permits.access.pair', {
                              location: t(`permits.location.${location}`),
                              zone: t(`permits.zone.${zone}`),
                            })}
                          </span>
                          {selected && <Check className="ms-auto h-3.5 w-3.5 max-md:shrink-0" aria-hidden />}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>
            <button
              type="button"
              aria-pressed={accessAreas.work_residence}
              onClick={() => setWorkResidence(!accessAreas.work_residence)}
              className={`inline-flex min-h-11 items-center gap-1.5 rounded-md border px-3 py-2 text-start text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9 ${
                accessAreas.work_residence
                  ? 'border-primary bg-primary-soft text-primary'
                  : 'border-border text-muted-foreground hover:bg-surface-tinted'
              }`}
            >
              <span className="h-2.5 w-2.5 rounded-full bg-info max-md:shrink-0" aria-hidden />
              {t('permits.zone.work_residence')}
              {accessAreas.work_residence && <Check className="ms-auto h-3.5 w-3.5" aria-hidden />}
            </button>
            {!hasAnyAccess && (
              <p className="text-xs text-destructive">{t('permits.form.accessRequired')}</p>
            )}
            {legacyNeedsLocation && (
              <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                {t('permits.form.legacyAccessWarning', {
                  zones: legacyLocationZones.map((zone) => t(`permits.zone.${zone}`)).join(', '),
                })}
              </p>
            )}
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">{t('permits.form.startDate')}</span>
            <input
              type="date"
              dir="ltr"
              className={`${inputCls} tabular-nums max-md:h-11 max-md:w-full max-md:px-2`}
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
          </label>

          {/* Validity */}
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="mb-1.5 font-semibold">{t('permits.form.permitValidity')}</legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
              {PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  aria-pressed={!customOpen && validity.value === preset.value && validity.unit === preset.unit}
                  onClick={() => {
                    setValidity({ value: preset.value, unit: preset.unit })
                    setCustomOpen(false)
                  }}
                  className={`rounded-lg border px-2 py-2 text-sm font-medium text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    !customOpen && validity.value === preset.value && validity.unit === preset.unit
                      ? 'border-primary bg-primary-soft text-primary'
                      : 'border-border text-muted-foreground hover:bg-surface-tinted'
                  }`}
                >
                  {t(`permits.form.${preset.label}`)}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={customOpen}
                onClick={() => setCustomOpen(true)}
                className={`rounded-lg border px-2 py-2 text-sm font-medium text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  customOpen
                    ? 'border-primary bg-primary-soft text-primary'
                    : 'border-border text-muted-foreground hover:bg-surface-tinted'
                }`}
              >
                {t('permits.form.customPeriod')}
              </button>
            </div>
            {customOpen && (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">{t('permits.form.durationValue')}</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    className={inputCls}
                    aria-label={t('permits.form.durationValue')}
                    value={validity.value || ''}
                    onChange={(e) => setValidity((current) => ({
                      ...current,
                      value: Number(e.target.value),
                    }))}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">{t('permits.form.durationUnit')}</span>
                  <select
                    className={inputCls}
                    aria-label={t('permits.form.durationUnit')}
                    value={validity.unit}
                    onChange={(e) => setValidity((current) => ({
                      ...current,
                      unit: e.target.value as Validity['unit'],
                    }))}
                  >
                    {(['day', 'week', 'month', 'year'] as const).map((unit) => (
                      <option key={unit} value={unit}>{t(`permits.form.unit${unit[0].toUpperCase()}${unit.slice(1)}`)}</option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </fieldset>

          {/* Purpose */}
          <label className="flex flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">{t('permits.form.purpose')}</span>
            <input
              className={inputCls}
              value={purpose}
              dir="auto"
              onChange={(e) => setPurpose(e.target.value)}
            />
          </label>

          {/* Signing manager — create only */}
          {!isEdit && (
            <label className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">{t('permits.form.signingManager')}</span>
              <select
                className={inputCls}
                value={managerId ?? ''}
                onChange={(e) => setManagerId(e.target.value ? Number(e.target.value) : null)}
              >
                <option value="">—</option>
                {managers?.filter((m) => m.active).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name_en ?? m.name_ar ?? m.title ?? String(m.id)}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* Send for approval — on by default; off holds the letter as a draft */}
          {!isEdit && (
            <div className="flex flex-col gap-1.5">
              <ToggleRow
                checked={sendForApproval}
                onChange={setSendForApproval}
                label={t('permits.form.sendForApproval')}
                hint={t('permits.form.sendForApprovalHint')}
              />
              {/* The chain routes via the manager's login account. Without one
                  the letter silently stays a draft — say so before it happens. */}
              {sendForApproval && !canRoute && (
                <p className="text-[0.75em] text-warning">
                  {t('permits.form.sendForApprovalUnroutable')}
                </p>
              )}
            </div>
          )}

          {/* People — create only (at least one required) */}
          {!isEdit && (
            <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
              <div className="flex items-center justify-between max-md:flex-wrap max-md:gap-x-2">
                <span className="text-xs font-medium text-foreground">
                  {t('permits.form.peopleRequired')}
                </span>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                  onClick={() => setPeople((r) => [...r, newRow()])}
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden />
                  {t('permits.form.addRow')}
                </button>
              </div>
              {(!hasPerson || !peopleComplete) && (
                <p className="text-xs text-muted-foreground">{t('permits.form.peopleRequiredHelp')}</p>
              )}
              {people.length === 0 ? null : (
                people.map((row) => (
                  <div key={row.key} className="flex flex-col gap-1.5">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1.3fr_1fr_1fr_1fr_auto]">
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-muted-foreground sm:sr-only">{t('permits.person.name')}</span>
                        <input
                          className={inputCls}
                          placeholder={t('permits.person.name')}
                          dir="auto"
                          value={row.name}
                          onChange={(e) => patchRow(row.key, { name: e.target.value })}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-muted-foreground sm:sr-only">{t('permits.person.uaeId')}</span>
                        <input
                          className={inputCls}
                          placeholder={t('permits.person.uaeId')}
                          value={row.uae_id ?? ''}
                          onChange={(e) => patchRow(row.key, { uae_id: e.target.value })}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-muted-foreground sm:sr-only">{t('permits.person.role')}</span>
                        <input
                          className={inputCls}
                          aria-label={t('permits.person.role')}
                          placeholder={t('permits.person.role')}
                          dir="auto"
                          value={row.role ?? ''}
                          onChange={(e) => patchRow(row.key, { role: e.target.value })}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-muted-foreground sm:sr-only">{t('permits.person.nationality')}</span>
                        <input
                          className={inputCls}
                          placeholder={t('permits.person.nationality')}
                          dir="auto"
                          value={row.nationality ?? ''}
                          onChange={(e) => patchRow(row.key, { nationality: e.target.value })}
                        />
                      </label>
                      <button
                        type="button"
                        aria-label={t('common.remove')}
                        className="inline-flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-destructive"
                        onClick={() => setPeople((r) => r.filter((x) => x.key !== row.key))}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden />
                      </button>
                    </div>
                    {/* Scan ID — label wraps the file input (no JS click needed) */}
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-primary">
                      <ScanLine className="h-3.5 w-3.5" aria-hidden />
                      {t('permits.person.scanId')}
                      <input
                        type="file"
                        accept="image/*,application/pdf"
                        aria-label={t('permits.person.scanId')}
                        className="sr-only"
                        onChange={(e) => {
                          const file = e.target.files?.[0]
                          if (file) void handleScanId(row.key, file)
                        }}
                      />
                    </label>
                  </div>
                ))
              )}
              <p className="flex items-center gap-1.5 text-[0.7rem] text-muted-foreground">
                <ScanLine className="h-3.5 w-3.5" aria-hidden />
                {t('permits.form.peopleScanHint')}
              </p>
            </div>
          )}

          {/* Vehicles — create only */}
          {!isEdit && (
            <div className="flex flex-col gap-2 rounded-lg border border-border p-3 max-md:p-2">
              <div className="flex items-center justify-between max-md:flex-wrap max-md:gap-x-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('permits.form.vehicles')}
                </span>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                  onClick={() => setVehicles((r) => [...r, newVehicleRow()])}
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden />
                  {t('permits.form.addVehicleRow')}
                </button>
              </div>
              {vehicles.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('permits.form.vehiclesHelp')}</p>
              ) : (
                vehicles.map((row) => (
                  <div key={row.key} className="flex flex-col gap-1.5">
                    {/* Row 1: plate + emirate + make/model + remove */}
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_0.9fr_1fr_auto]">
                      <input
                        className={`${inputCls} font-mono`}
                        placeholder={t('permits.vehicle.plate')}
                        value={row.plate_no ?? ''}
                        onChange={(e) => patchVehicle(row.key, { plate_no: e.target.value })}
                      />
                      <select
                        className={inputCls}
                        aria-label={t('permits.vehicle.plateEmirate')}
                        value={row.plate_emirate ?? ''}
                        onChange={(e) =>
                          patchVehicle(row.key, { plate_emirate: e.target.value || undefined })
                        }
                      >
                        <option value="">{t('permits.vehicle.plateEmirate')}</option>
                        {EMIRATES.map((em) => (
                          <option key={em.value} value={em.value}>
                            {em.label}
                          </option>
                        ))}
                      </select>
                      <input
                        className={inputCls}
                        placeholder={t('permits.vehicle.makeModel')}
                        dir="auto"
                        value={row.make_model ?? ''}
                        onChange={(e) => patchVehicle(row.key, { make_model: e.target.value })}
                      />
                      <button
                        type="button"
                        aria-label={t('common.remove')}
                        className="inline-flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-destructive"
                        onClick={() => setVehicles((r) => r.filter((x) => x.key !== row.key))}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden />
                      </button>
                    </div>
                    {/* Registration expiry gets a full row on phones for the native date control. */}
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      <input
                        className={inputCls}
                        placeholder={t('permits.vehicle.colour')}
                        dir="auto"
                        value={row.colour ?? ''}
                        onChange={(e) => patchVehicle(row.key, { colour: e.target.value })}
                      />
                      <input
                        className={inputCls}
                        placeholder={t('permits.vehicle.vehicleType')}
                        dir="auto"
                        value={row.vehicle_type ?? ''}
                        onChange={(e) => patchVehicle(row.key, { vehicle_type: e.target.value })}
                      />
                      <input
                        className={inputCls}
                        placeholder={t('permits.vehicle.plateCategory')}
                        value={row.plate_category ?? ''}
                        onChange={(e) => patchVehicle(row.key, { plate_category: e.target.value })}
                      />
                      <input
                        className={`${inputCls} font-mono`}
                        placeholder={t('permits.vehicle.trafficNo')}
                        value={row.traffic_no ?? ''}
                        onChange={(e) => patchVehicle(row.key, { traffic_no: e.target.value })}
                      />
                      <label className="flex flex-col gap-1 max-md:col-span-full max-md:min-w-0">
                        <span className="text-xs text-muted-foreground">{t('permits.vehicle.regExpiry')}</span>
                        <input
                          type="date"
                          aria-label={t('permits.vehicle.regExpiry')}
                          className={`${inputCls} font-mono max-md:h-11 max-md:w-full max-md:px-2 max-md:font-sans max-md:tabular-nums max-md:[direction:ltr]`}
                          value={row.reg_expiry ?? ''}
                          onChange={(e) => patchVehicle(row.key, { reg_expiry: e.target.value })}
                        />
                      </label>
                    </div>
                    {/* Scan licence — label wraps the file input (no JS click needed) */}
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-primary">
                      <ScanLine className="h-3.5 w-3.5" aria-hidden />
                      {t('permits.vehicle.scanLicence')}
                      <input
                        type="file"
                        accept="image/*,application/pdf"
                        aria-label={t('permits.vehicle.scanLicence')}
                        className="sr-only"
                        onChange={(e) => {
                          const file = e.target.files?.[0]
                          if (file) void handleScanLicence(row.key, file)
                        }}
                      />
                    </label>
                  </div>
                ))
              )}
              <p className="flex items-center gap-1.5 text-[0.7rem] text-muted-foreground">
                <Car className="h-3.5 w-3.5" aria-hidden />
                {t('permits.form.docsAfterHint')}
              </p>
            </div>
          )}

          {/* Permit paper — optional, last: the issued paper isn't always in
              hand at creation. Managed from the detail view once issued. */}
          {!isEdit && (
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
                className="flex items-center gap-3 rounded-xl border border-dashed border-border-strong bg-surface px-3 py-3 text-start hover:border-ring hover:bg-surface-tinted"
              >
                <span className="grid h-9 w-9 flex-none place-items-center rounded-lg bg-primary-soft text-primary">
                  <Upload className="h-[18px] w-[18px]" aria-hidden />
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-semibold text-foreground">
                    {docFile ? docFile.name : t('permits.paper.upload')}
                  </span>
                  <span className="block text-xs text-muted-foreground">{t('permits.paper.uploadHelp')}</span>
                </span>
              </button>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3">
          {permit && (
            <DialogDescription className="me-auto basis-full text-sm leading-snug text-foreground sm:flex-1 max-md:min-w-0 max-md:[overflow-wrap:anywhere]">
              {permitEditNotice(t, permit)}
            </DialogDescription>
          )}
          <Button type="button" variant="ghost" className={footerButtonCls} onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            className={footerButtonCls}
            disabled={!canSave || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {isEdit ? t('permits.form.save') : t('permits.form.create')}
          </Button>
        </div>
      </DialogContent>
    </DialogRoot>
  )
}
