/**
 * AccidentDialog — file an incident report, on its own page beside the
 * official letter it will produce.
 *
 * The report is written in the session's language only: the location and the
 * description go to the `_ar` fields in an Arabic session and to the `_en`
 * fields in an English one, and nothing is asked in the other language. The
 * GSSG-VA letter is Arabic, so an English report gets its Arabic wording on the
 * letter step, once (`VehicleAccidentLetterPage`). The paper beside the form
 * fills in while the operator types; in an English session its location and
 * description say that the Arabic is added when the letter is issued.
 *
 * There is no damage-cost input: insurance covers the damage and the
 * technician estimates the cost. The insurance claim is optional here and can
 * be added later from the register.
 *
 * Photos are uploaded first (`kind=accident`) and the returned ids are what the
 * report is created with, so a failed upload never leaves a report that claims
 * evidence it does not have.
 *
 * Opened from the vehicle file the vehicle is fixed; opened from a counter or
 * the hub it is chosen here, starting on `initialVehicleId`.
 */

import { useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { zodResolver } from '@hookform/resolvers/zod'
import { Controller, useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { ExternalLink, Info, Plus, X } from 'lucide-react'
import { Link } from 'react-router-dom'
import { z } from 'zod'

import { Field, FieldGrid, FormAlert } from '@/components/forms/DialogShell'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { FileUploadZone } from '@/components/ui/file-upload-zone'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { ApiError, api } from '@/lib/api'
import type {
  VehicleAccidentRead,
  VehicleFileRead,
  VehicleListItem,
  VehicleMovementRead,
} from '@/lib/api'
import { isArabic, localized } from '@/lib/language'
import { toast } from '@/lib/toast'

import {
  EMPTY_INSURANCE,
  IMAGE_ACCEPT,
  VEHICLE_QUERY_KEYS,
  buildMovementAccidentDescription,
  employeeLabel,
  formatCount,
  formatMovementDateTime,
  insurancePayload,
  invalidateVehicleQueries,
  nowTime,
  plateLabel,
  todayIso,
  vehicleErrorMessage,
  type InsuranceDraft,
} from '../vehicleUtils'
import { AccidentPaper } from './AccidentPaper'
import { DamageCover, InsuranceFields } from './AccidentInsurance'
import { PlateChip } from './PlateChip'
import {
  RequestBody,
  RequestFooter,
  RequestPaperLabel,
  RequestSection,
  RequestShell,
} from './RequestShell'
import { RecordEmployeesContext } from '@/components/application/recordEmployees'
import { VehicleEmployeeField } from './VehicleEmployeeField'
import { VehicleFileThumb } from './VehicleFileViewer'

const schema = z.object({
  vehicle_id: z.string().min(1),
  employee_id: z.string(),
  date: z.string().min(1),
  time: z.string().min(1),
  location: z.string().trim().min(1),
  description: z.string().trim().min(1),
  police_ref: z.string().trim().max(64),
})

type Values = z.output<typeof schema>

/** What the letter shows before the book exists. */
const REF_PLACEHOLDER = 'VA-____'

/** Stable empty fleet for a fixed-vehicle report opened before the list loads. */
const NO_VEHICLES: readonly VehicleListItem[] = []

/** The subset of a vehicle the dialog needs to lock onto one. */
export interface AccidentDialogVehicle {
  id: number
  plate_code?: string | null
  plate_number: string
  plate_label?: string | null
}

function lockedPlateLabel(vehicle: AccidentDialogVehicle): string {
  return vehicle.plate_label?.trim() || plateLabel(vehicle)
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Fixed vehicle (vehicle file), or `null` to let the operator choose. */
  vehicle?: AccidentDialogVehicle | null
  /** The vehicle chosen at a counter: where the picker starts. */
  initialVehicleId?: number | null
  /** Optional returned damaged movement starting this report draft. */
  sourceMovement?: VehicleMovementRead | null
  /** Optional handler to open an existing linked accident report on 409 conflict. */
  onViewExistingAccident?: (accidentId: number, vehicleId: number) => void
  onSaved?: (accident: VehicleAccidentRead) => void
}

export function AccidentDialog({
  open,
  onOpenChange,
  vehicle = null,
  initialVehicleId = null,
  sourceMovement = null,
  onViewExistingAccident,
  onSaved,
}: Props): React.JSX.Element {
  const { t } = useTranslation()
  // The form owns the mutation (photo uploads + report); the shell owns
  // dismissal, so the whole sequence is reported up to it as one busy state.
  const [busy, setBusy] = useState(false)
  // The fleet list feeds the picker and, for a fixed vehicle too, the paper
  // (Arabic type, VIN, site).
  const vehiclesQuery = useQuery({
    queryKey: [...VEHICLE_QUERY_KEYS.list, {}],
    queryFn: () => api.listVehicles({}),
    enabled: open,
    staleTime: 60_000,
  })
  const sitesQuery = useQuery({
    queryKey: VEHICLE_QUERY_KEYS.sites,
    queryFn: () => api.listVehicleSites(),
    enabled: open,
    staleTime: 60_000,
  })
  const options = vehiclesQuery.data
  const lockedVehicle: AccidentDialogVehicle | null =
    vehicle ??
    (sourceMovement
      ? {
          id: sourceMovement.vehicle_id,
          plate_number: sourceMovement.vehicle_plate_label,
          plate_label: sourceMovement.vehicle_plate_label,
        }
      : null)

  return (
    <RequestShell
      open={open}
      onOpenChange={onOpenChange}
      title={t('vehicles.newReport')}
      description={t('vehicles.addAccidentDesc')}
      busy={busy}
    >
      {/* A fixed vehicle needs nothing from the fleet list but the paper's
          extra facts, so its form opens at once; the picker waits for the
          list, and a failed list says so with a retry instead of loading
          forever. */}
      {options || lockedVehicle ? (
        <AccidentForm
          locked={lockedVehicle}
          initialVehicleId={initialVehicleId}
          sourceMovement={sourceMovement}
          options={options ?? NO_VEHICLES}
          sites={sitesQuery.data ?? []}
          onViewExistingAccident={onViewExistingAccident}
          onSaved={onSaved}
          onOpenChange={onOpenChange}
          onBusyChange={setBusy}
        />
      ) : vehiclesQuery.isError ? (
        <RequestBody>
          <p role="alert" className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
            {t('common.loadError')}
            <Button type="button" variant="secondary" size="sm" onClick={() => void vehiclesQuery.refetch()}>
              {t('common.retry')}
            </Button>
          </p>
        </RequestBody>
      ) : (
        <RequestBody>
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-2/3" />
        </RequestBody>
      )}
    </RequestShell>
  )
}

function AccidentForm({
  locked,
  initialVehicleId,
  sourceMovement,
  options,
  sites,
  onViewExistingAccident,
  onSaved,
  onOpenChange,
  onBusyChange,
}: {
  locked: AccidentDialogVehicle | null
  initialVehicleId: number | null
  sourceMovement: VehicleMovementRead | null
  options: readonly VehicleListItem[]
  sites: readonly { id: number; name_ar: string; name_en: string }[]
  onViewExistingAccident?: (accidentId: number, vehicleId: number) => void
  onSaved?: (accident: VehicleAccidentRead) => void
  onOpenChange: (open: boolean) => void
  onBusyChange: (busy: boolean) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const arabicSession = isArabic(i18n.language)
  const queryClient = useQueryClient()
  const fieldId = useId()
  const alertId = `${fieldId}-alert`

  const [linkedPhotos, setLinkedPhotos] = useState<VehicleFileRead[]>(
    () => sourceMovement?.damage_photos ?? [],
  )
  const [photos, setPhotos] = useState<File[]>([])
  const uploads = useRef(new WeakMap<File, Map<number, number>>())
  const [insurance, setInsurance] = useState<InsuranceDraft>(EMPTY_INSURANCE)
  const [insuranceOpen, setInsuranceOpen] = useState(false)
  const [serverError, setServerError] = useState<string | null>(null)
  const [existingAccidentId, setExistingAccidentId] = useState<number | null>(
    () => sourceMovement?.accident_id ?? null,
  )

  const startId =
    locked?.id ??
    (options.some((option) => option.id === initialVehicleId) ? initialVehicleId : null) ??
    options[0]?.id

  const {
    register,
    control,
    handleSubmit,
    watch,
    formState: { errors },
  } = useForm<z.input<typeof schema>, unknown, Values>({
    resolver: zodResolver(schema),
    defaultValues: sourceMovement
      ? {
          vehicle_id: String(sourceMovement.vehicle_id),
          employee_id: sourceMovement.employee_id,
          // Keep incident date, time, and location blank so the operator
          // explicitly confirms actual incident facts rather than copying
          // the observed return timestamp as the accident time.
          date: '',
          time: '',
          location: '',
          description: buildMovementAccidentDescription(sourceMovement, t, i18n.language),
          police_ref: '',
        }
      : {
          vehicle_id: String(startId ?? ''),
          employee_id: '',
          date: todayIso(),
          time: nowTime(),
          location: '',
          description: '',
          police_ref: '',
        },
  })

  const mutation = useMutation({
    onMutate: () => onBusyChange(true),
    onSettled: () => onBusyChange(false),
    mutationFn: async (values: Values): Promise<VehicleAccidentRead> => {
      const vehicleId = Number(values.vehicle_id)
      const photoIds = linkedPhotos.map((photo) => photo.id)
      // Uploads commit before the report. A retry can change vehicles and
      // then switch back, so retain each file's ID per vehicle for this draft.
      for (const file of photos) {
        const byVehicle = uploads.current.get(file) ?? new Map<number, number>()
        let fileId = byVehicle.get(vehicleId)
        if (fileId == null) {
          fileId = (await api.uploadVehicleFile(vehicleId, 'accident', file)).id
          byVehicle.set(vehicleId, fileId)
          uploads.current.set(file, byVehicle)
        }
        photoIds.push(fileId)
      }
      // One language: the session's.
      return api.createVehicleAccident({
        vehicle_id: vehicleId,
        employee_id: values.employee_id || null,
        date: values.date,
        time: values.time,
        location_ar: arabicSession ? values.location : null,
        location_en: arabicSession ? null : values.location,
        description_ar: arabicSession ? values.description : null,
        description_en: arabicSession ? null : values.description,
        police_ref: values.police_ref || null,
        photo_file_ids: Array.from(new Set(photoIds)),
        ...(sourceMovement ? { movement_id: sourceMovement.id } : {}),
        ...insurancePayload(insurance),
      })
    },
    onSuccess: (accident) => {
      invalidateVehicleQueries(queryClient, {
        vehicleId: accident.vehicle_id,
        registers: sourceMovement ? ['accidents', 'movements'] : ['accidents'],
      })
      toast.success(t('vehicles.accidentFiled'))
      onSaved?.(accident)
      onOpenChange(false)
    },
    onError: (err) => {
      const message = vehicleErrorMessage(err)
      setServerError(message)
      if (
        err instanceof ApiError &&
        err.code === 'VEHICLE_MOVEMENT_ACCIDENT_EXISTS' &&
        sourceMovement
      ) {
        const rawAccidentId = (err.details as Record<string, unknown> | undefined)?.accident_id
        if (typeof rawAccidentId === 'number') {
          setExistingAccidentId(rawAccidentId)
        }
        invalidateVehicleQueries(queryClient, {
          vehicleId: sourceMovement.vehicle_id,
          registers: ['accidents', 'movements'],
        })
      }
      toast.error(message)
    },
  })

  const invalid = Object.keys(errors).length > 0
  const alert = serverError ?? (invalid ? t('vehicles.requiredFields') : null)
  const flag = (
    field: keyof Values,
  ): { 'aria-invalid'?: true; 'aria-describedby'?: string } =>
    errors[field] ? { 'aria-invalid': true, 'aria-describedby': alertId } : {}

  const selectedId = watch('vehicle_id')
  const noVehicles = !locked && options.length === 0
  const current = options.find((option) => String(option.id) === selectedId) ?? null
  const site = sites.find((entry) => entry.id === current?.site_id)
  const employeeId = watch('employee_id')
  const employeeQuery = useQuery({
    queryKey: ['vehicle-employee', employeeId],
    queryFn: () => api.getVehicleEmployee(employeeId),
    enabled: Boolean(employeeId),
    retry: false,
    staleTime: 60_000,
  })
  const movementEmployeeFallback =
    sourceMovement && employeeId === sourceMovement.employee_id
      ? sourceMovement.employee_name_ar || sourceMovement.employee_name_en
      : null
  const driver = employeeId
    ? employeeQuery.data?.name_ar ||
      employeeQuery.data?.name_en ||
      movementEmployeeFallback ||
      employeeId
    : null
  const dir = arabicSession ? 'rtl' : 'ltr'

  const paper = (
    <>
      <RequestPaperLabel>{t('vehicles.liveLetter')}</RequestPaperLabel>
      <div className="overflow-x-auto">
        <AccidentPaper
          reference={REF_PLACEHOLDER}
          facts={{
            plateLabel: current ? plateLabel(current) : locked ? lockedPlateLabel(locked) : '',
            vehicleTypeAr: current
              ? current.type_ar || current.type_en
              : sourceMovement
                ? sourceMovement.vehicle_type_ar || sourceMovement.vehicle_type_en
                : '',
            vin: current?.vin,
            siteAr: site ? site.name_ar || site.name_en : '',
            date: watch('date'),
            time: watch('time'),
            driver,
            // Only Arabic typing reaches the Arabic letter.
            locationAr: arabicSession ? watch('location') : null,
            policeRef: watch('police_ref'),
            status: 'open',
            descriptionAr: arabicSession ? watch('description') : null,
          }}
        />
      </div>
    </>
  )

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      noValidate
      onSubmit={handleSubmit((values) => {
        setServerError(null)
        mutation.mutate(values)
      })}
    >
      <RequestBody aside={paper} asideLabel={t('vehicles.liveLetter')}>
        <FormAlert id={alertId} message={alert} />

        {existingAccidentId != null && sourceMovement && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-raised px-3.5 py-2.5 text-xs"
          >
            <span className="font-medium text-foreground">
              {t('vehicles.movements.linkedAccident', {
                id: formatCount(existingAccidentId),
              })}
            </span>
            {onViewExistingAccident ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  onOpenChange(false)
                  onViewExistingAccident(existingAccidentId, sourceMovement.vehicle_id)
                }}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                {t('vehicles.movements.viewAccidentReport')}
              </Button>
            ) : (
              <Link
                to={`/vehicles/${sourceMovement.vehicle_id}?tab=accidents&accident=${existingAccidentId}`}
                className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                onClick={() => onOpenChange(false)}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                {t('vehicles.movements.viewAccidentReport')}
              </Link>
            )}
          </div>
        )}

        {sourceMovement && (
          <section
            aria-label={t('vehicles.movements.accidentPrefillTitle')}
            className="flex flex-col gap-2.5 rounded-xl border border-primary/25 bg-primary-soft/50 p-3.5 text-xs"
          >
            <div className="flex items-start gap-2">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
              <div className="min-w-0">
                <h3 className="font-semibold text-foreground">
                  {t('vehicles.movements.accidentPrefillTitle')}
                </h3>
                <p className="mt-0.5 leading-relaxed text-muted-foreground">
                  {t('vehicles.movements.accidentPrefillNotice')}
                </p>
              </div>
            </div>
            <dl className="grid grid-cols-1 gap-2 border-t border-hairline pt-2 sm:grid-cols-2">
              <div>
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.observedAtReturn')}
                </dt>
                <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                  <bdi>{formatMovementDateTime(sourceMovement.returned_at, i18n.language)}</bdi>
                </dd>
              </div>
              <div>
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.custodianOnTrip')}
                </dt>
                <dd className="mt-0.5 font-medium text-foreground">
                  <span dir="auto">
                    {employeeLabel(sourceMovement, i18n.language, sourceMovement.employee_id)}
                  </span>{' '}
                  <bdi dir="ltr" className="font-mono text-muted-foreground">
                    ({sourceMovement.employee_id})
                  </bdi>
                </dd>
              </div>
              <div>
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.checkedOutAt')}
                </dt>
                <dd className="mt-0.5 font-mono tabular-nums text-foreground">
                  <bdi>{formatMovementDateTime(sourceMovement.checked_out_at, i18n.language)}</bdi>
                </dd>
              </div>
              <div>
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.tripOdometerSummary')}
                </dt>
                <dd className="mt-0.5 font-mono tabular-nums text-foreground">
                  <bdi dir="ltr">{formatCount(sourceMovement.checkout_odometer_km)}</bdi>
                  {arabicSession ? ' ← ' : ' → '}
                  <bdi dir="ltr">
                    {sourceMovement.return_odometer_km != null
                      ? formatCount(sourceMovement.return_odometer_km)
                      : '—'}
                  </bdi>{' '}
                  {t('vehicles.km')}
                  {sourceMovement.distance_km != null && (
                    <>
                      {' ('}
                      <bdi dir="ltr">+{formatCount(sourceMovement.distance_km)}</bdi>{' '}
                      {t('vehicles.km')}
                      {')'}
                    </>
                  )}
                </dd>
              </div>
            </dl>
            {(sourceMovement.damage_zones?.length ?? 0) > 0 && (
              <div className="flex flex-wrap gap-1">
                {(sourceMovement.damage_zones ?? []).map((zone) => (
                  <Badge key={zone} tone="danger" className="text-[0.66rem]">
                    {t(`vehicles.movements.zones.${zone}`)}
                  </Badge>
                ))}
              </div>
            )}
            {sourceMovement.return_notes && (
              <p className="rounded-lg border border-hairline bg-surface px-2.5 py-1.5 text-foreground" dir="auto">
                <span className="font-medium text-muted-foreground">
                  {t('vehicles.movements.returnNoteLabel')}:{' '}
                </span>
                {sourceMovement.return_notes}
              </p>
            )}
          </section>
        )}

        <RequestSection index={1} title={t('vehicles.request.incident')}>
          <FieldGrid>
            {locked ? (
              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <Label id={`${fieldId}-vehicle-label`}>{t('vehicles.selectedVehicle')}</Label>
                <div role="group" aria-labelledby={`${fieldId}-vehicle-label`}>
                  <PlateChip plate={lockedPlateLabel(locked)} />
                </div>
              </div>
            ) : (
              <Field
                id={`${fieldId}-vehicle`}
                label={t('vehicles.selectedVehicle')}
                required
                full
                error={noVehicles ? t('vehicles.noVehicles') : undefined}
              >
                <Controller
                  control={control}
                  name="vehicle_id"
                  render={({ field }) => (
                    <Select
                      value={field.value}
                      onValueChange={field.onChange}
                      disabled={noVehicles}
                    >
                      <SelectTrigger id={`${fieldId}-vehicle`} {...flag('vehicle_id')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {options.map((option) => (
                          <SelectItem key={option.id} value={String(option.id)}>
                            <bdi dir="ltr" className="font-mono">
                              {plateLabel(option)}
                            </bdi>
                            {' · '}
                            {localized(option.type_ar, option.type_en, i18n.language)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
              </Field>
            )}
            <Field id={`${fieldId}-date`} label={t('vehicles.date')} required>
              <Input
                id={`${fieldId}-date`}
                type="date"
                className="font-mono"
                {...register('date')}
                {...flag('date')}
              />
            </Field>
            <Field id={`${fieldId}-time`} label={t('vehicles.time')} required>
              <Input
                id={`${fieldId}-time`}
                type="time"
                className="font-mono"
                {...register('time')}
                {...flag('time')}
              />
            </Field>
            <Controller
              control={control}
              name="employee_id"
              render={({ field }) => (
                <RecordEmployeesContext.Provider value={sourceMovement
                  ? [{
                      id: sourceMovement.employee_id,
                      name_en: sourceMovement.employee_name_en ?? sourceMovement.employee_id,
                      name_ar: sourceMovement.employee_name_ar,
                    }]
                  : []}>
                  <VehicleEmployeeField
                    employeeId={field.value || null}
                    onChange={(next) => field.onChange(next ?? '')}
                    hint={
                      sourceMovement
                        ? t('vehicles.movements.accidentCustodianHint')
                        : t('vehicles.unassigned')
                    }
                  />
                </RecordEmployeesContext.Provider>
              )}
            />
            <Field id={`${fieldId}-police`} label={t('vehicles.policeRef')}>
              <Input
                id={`${fieldId}-police`}
                dir="ltr"
                className="font-mono"
                {...register('police_ref')}
              />
            </Field>
            <Field id={`${fieldId}-location`} label={t('vehicles.location')} required full>
              <Input
                id={`${fieldId}-location`}
                dir={dir}
                {...register('location')}
                {...flag('location')}
              />
            </Field>
            <Field id={`${fieldId}-desc`} label={t('vehicles.description')} required full>
              <Textarea
                id={`${fieldId}-desc`}
                dir={dir}
                rows={3}
                {...register('description')}
                {...flag('description')}
              />
            </Field>
          </FieldGrid>
        </RequestSection>

        <RequestSection index={2} title={t('vehicles.request.photos')}>
          {linkedPhotos.length > 0 && sourceMovement && (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-muted-foreground">
                {t('vehicles.movements.reusedPhotosHint')}
              </p>
              <ul className="flex flex-col gap-1.5">
                {linkedPhotos.map((photo) => (
                  <li
                    key={`linked-${photo.id}`}
                    className="flex items-center gap-2.5 rounded-lg border border-border bg-surface-raised px-2.5 py-2"
                  >
                    <VehicleFileThumb
                      vehicleId={sourceMovement.vehicle_id}
                      file={photo}
                      siblings={linkedPhotos}
                      className="h-10 w-12 shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-foreground" dir="auto">
                        {photo.original_name}
                      </span>
                      <span className="text-[0.68rem] text-muted-foreground">
                        {t('vehicles.movements.reusedFromReturn')}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setLinkedPhotos((list) => list.filter((item) => item.id !== photo.id))
                      }
                      disabled={mutation.isPending}
                      aria-label={`${t('common.remove')} — ${photo.original_name}`}
                      className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    >
                      <X className="h-4 w-4" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {photos.length > 0 && (
            <ul className="flex flex-col gap-1.5">
              {photos.map((file, index) => (
                <li
                  key={`${file.name}-${index}`}
                  className="flex items-center gap-2 rounded-lg border border-border bg-surface-raised px-3 py-2"
                >
                  <span className="min-w-0 flex-1 truncate text-sm text-foreground" dir="auto">
                    {file.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => setPhotos((list) => list.filter((_, i) => i !== index))}
                    disabled={mutation.isPending}
                    aria-label={`${t('common.remove')} — ${file.name}`}
                    className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  >
                    <X className="h-4 w-4" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <FileUploadZone
            accept={IMAGE_ACCEPT}
            label={t('vehicles.uploadPhotos')}
            hint={`${t('vehicles.photosHint')} ${t('vehicles.photosLabel')}: ${formatCount(linkedPhotos.length + photos.length)}`}
            disabled={mutation.isPending}
            onFile={(file) => setPhotos((list) => [...list, file])}
          />
        </RequestSection>

        <RequestSection
          index={3}
          title={t('vehicles.request.damageInsurance')}
          note={t('vehicles.insurance.optional')}
        >
          <DamageCover />
          {insuranceOpen ? (
            <InsuranceFields
              draft={insurance}
              onChange={setInsurance}
              disabled={mutation.isPending}
            />
          ) : (
            <Button
              type="button"
              variant="link"
              className="h-auto self-start p-0"
              aria-expanded={false}
              onClick={() => setInsuranceOpen(true)}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
              {t('vehicles.insurance.add')}
            </Button>
          )}
        </RequestSection>
      </RequestBody>

      <RequestFooter busy={mutation.isPending}>
        <Button
          type="submit"
          size="lg"
          className="sm:min-w-[11rem]"
          disabled={mutation.isPending || !selectedId || existingAccidentId != null}
        >
          {mutation.isPending ? t('common.saving') : t('vehicles.save')}
        </Button>
      </RequestFooter>
    </form>
  )
}
