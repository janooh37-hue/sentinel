/**
 * Read-only movement record inspector: displays check-out details (including
 * departure fuel or "Not recorded" on legacy trips), return readings, distance
 * driven, return fuel level, cleanliness, and — when damage was reported — the
 * read-only top-view sedan diagram with persisted damage marks and comments.
 */

import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { DialogBody, DialogFooter, DialogShell } from '@/components/forms/DialogShell'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import type { VehicleMovementRead } from '@/lib/api'
import { localized } from '@/lib/language'

import {
  EMPTY_VALUE,
  cleanlinessTone,
  conditionTone,
  employeeLabel,
  formatCount,
  formatMovementDateTime,
} from '../vehicleUtils'
import { PlateChip } from './PlateChip'
import { VehicleInspectionDiagram } from './VehicleInspectionDiagram'
import { VehicleStatusBadge } from './VehicleStatusBadge'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  movement: VehicleMovementRead
  canEdit?: boolean
  onStartReturn?: (movement: VehicleMovementRead) => void
}

export function MovementDetailDialog({
  open,
  onOpenChange,
  movement,
  canEdit = false,
  onStartReturn,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const driverName = employeeLabel(movement, lang, movement.employee_id)
  const isReturned = movement.status === 'returned'
  const showDamageDiagram =
    movement.condition_status === 'damaged' || (movement.damage_zones?.length ?? 0) > 0

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      title={t('vehicles.movements.detailTitle')}
      description={t('vehicles.movements.detailDesc')}
      size="lg"
    >
      <DialogBody>
        {/* Header identity card */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-raised p-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <PlateChip plate={movement.vehicle_plate_label} size="sm" />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-foreground" dir="auto">
                {localized(movement.vehicle_type_ar, movement.vehicle_type_en, lang)}
              </p>
              <p className="text-xs text-muted-foreground">
                <span dir="auto">{driverName}</span>{' '}
                <bdi dir="ltr" className="font-mono">
                  ({movement.employee_id})
                </bdi>
              </p>
            </div>
          </div>
          <VehicleStatusBadge family="movement" status={movement.status} />
        </div>

        {/* Check-out & Return telemetry */}
        <div className="grid gap-3 sm:grid-cols-2">
          <section className="rounded-xl border border-border bg-surface p-3">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.06em] text-muted-foreground">
              {t('vehicles.movements.checkoutSection')}
            </h3>
            <dl className="flex flex-col gap-2 text-xs">
              <div>
                <dt className="text-muted-foreground">{t('vehicles.movements.checkedOutAt')}</dt>
                <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                  <bdi dir="ltr">{formatMovementDateTime(movement.checked_out_at, lang)}</bdi>
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  {t('vehicles.movements.startingOdometer')}
                </dt>
                <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                  <bdi dir="ltr">{formatCount(movement.checkout_odometer_km)}</bdi>{' '}
                  {t('vehicles.km')}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  {t('vehicles.movements.checkoutFuelLevel')}
                </dt>
                <dd className="mt-0.5">
                  {movement.checkout_fuel_level ? (
                    <Badge tone="neutral">
                      {t(`vehicles.movements.fuel.${movement.checkout_fuel_level}`)}
                    </Badge>
                  ) : (
                    <span className="text-muted-foreground">
                      {t('vehicles.movements.notRecorded')}
                    </span>
                  )}
                </dd>
              </div>
              {movement.checked_out_by_actor && (
                <div>
                  <dt className="text-muted-foreground">{t('vehicles.movements.recordedBy')}</dt>
                  <dd className="mt-0.5 font-mono text-foreground">
                    <bdi dir="ltr">{movement.checked_out_by_actor}</bdi>
                  </dd>
                </div>
              )}
              {movement.checkout_notes && (
                <div>
                  <dt className="text-muted-foreground">
                    {t('vehicles.movements.checkoutNoteLabel')}
                  </dt>
                  <dd className="mt-0.5 whitespace-pre-wrap text-foreground" dir="auto">
                    {movement.checkout_notes}
                  </dd>
                </div>
              )}
            </dl>
          </section>

          <section className="rounded-xl border border-border bg-surface p-3">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.06em] text-muted-foreground">
              {t('vehicles.movements.returnSection')}
            </h3>
            {isReturned ? (
              <dl className="flex flex-col gap-2 text-xs">
                <div>
                  <dt className="text-muted-foreground">{t('vehicles.movements.returnedAt')}</dt>
                  <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                    <bdi dir="ltr">{formatMovementDateTime(movement.returned_at, lang)}</bdi>
                  </dd>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <dt className="text-muted-foreground">
                      {t('vehicles.movements.returnOdometer')}
                    </dt>
                    <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                      {movement.return_odometer_km != null ? (
                        <>
                          <bdi dir="ltr">{formatCount(movement.return_odometer_km)}</bdi>{' '}
                          {t('vehicles.km')}
                        </>
                      ) : (
                        EMPTY_VALUE
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">
                      {t('vehicles.movements.distanceDriven')}
                    </dt>
                    <dd className="mt-0.5 font-mono font-semibold tabular-nums text-primary-text">
                      {movement.distance_km != null ? (
                        <>
                          <bdi dir="ltr">{formatCount(movement.distance_km)}</bdi>{' '}
                          {t('vehicles.km')}
                        </>
                      ) : (
                        EMPTY_VALUE
                      )}
                    </dd>
                  </div>
                </div>
                {movement.returned_by_actor && (
                  <div>
                    <dt className="text-muted-foreground">{t('vehicles.movements.recordedBy')}</dt>
                    <dd className="mt-0.5 font-mono text-foreground">
                      <bdi dir="ltr">{movement.returned_by_actor}</bdi>
                    </dd>
                  </div>
                )}
              </dl>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t('vehicles.movements.stillCheckedOut')}
              </p>
            )}
          </section>
        </div>

        {/* Return assessment & read-only inspection diagram */}
        {isReturned && (
          <section className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3">
            <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-muted-foreground">
              {t('vehicles.movements.assessmentSection')}
            </h3>

            <dl className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="rounded-lg border border-hairline bg-surface-raised px-2.5 py-2">
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.returnFuelLevel')}
                </dt>
                <dd className="mt-1">
                  {movement.fuel_level ? (
                    <Badge tone="info">
                      {t(`vehicles.movements.fuel.${movement.fuel_level}`)}
                    </Badge>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {t('vehicles.movements.notRecorded')}
                    </span>
                  )}
                </dd>
              </div>
              <div className="rounded-lg border border-hairline bg-surface-raised px-2.5 py-2">
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.cleanlinessLabel')}
                </dt>
                <dd className="mt-1">
                  {movement.cleanliness ? (
                    <Badge tone={cleanlinessTone(movement.cleanliness)}>
                      {t(`vehicles.movements.cleanliness.${movement.cleanliness}`)}
                    </Badge>
                  ) : (
                    EMPTY_VALUE
                  )}
                </dd>
              </div>
              <div className="rounded-lg border border-hairline bg-surface-raised px-2.5 py-2">
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.conditionLabel')}
                </dt>
                <dd className="mt-1">
                  {movement.condition_status ? (
                    <Badge tone={conditionTone(movement.condition_status)}>
                      {t(`vehicles.movements.condition.${movement.condition_status}`)}
                    </Badge>
                  ) : (
                    EMPTY_VALUE
                  )}
                </dd>
              </div>
            </dl>

            {showDamageDiagram && (
              <VehicleInspectionDiagram
                selectedZones={movement.damage_zones ?? []}
                interactive={false}
                showTextualSelector={false}
                compact
              />
            )}

            {movement.return_notes && (
              <div className="rounded-lg border border-hairline bg-surface-raised px-3 py-2 text-xs">
                <span className="block text-[0.68rem] font-medium text-muted-foreground">
                  {t('vehicles.movements.returnNotes')}
                </span>
                <p className="mt-1 whitespace-pre-wrap text-foreground" dir="auto">
                  {movement.return_notes}
                </p>
              </div>
            )}
          </section>
        )}
      </DialogBody>

      <DialogFooter>
        <Link
          to={`/vehicles/${movement.vehicle_id}?tab=movements`}
          className={buttonVariants({ variant: 'ghost', size: 'sm' })}
          onClick={() => onOpenChange(false)}
        >
          {t('vehicles.movements.openVehicleFile')}
        </Link>
        {!isReturned && canEdit && !movement.vehicle_archived && onStartReturn && (
          <Button
            type="button"
            onClick={() => {
              onOpenChange(false)
              onStartReturn(movement)
            }}
          >
            {t('vehicles.movements.recordReturn')}
          </Button>
        )}
        <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
          {t('common.close')}
        </Button>
      </DialogFooter>
    </DialogShell>
  )
}
