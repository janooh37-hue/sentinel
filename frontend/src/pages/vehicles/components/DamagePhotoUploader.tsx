/**
 * Phone-friendly multi-photo control for vehicle movement damage evidence.
 *
 * Provides two clear entry points:
 * - "Take photo" (`capture="environment"`) for direct mobile rear-camera capture
 * - "Choose photos" (`multiple`) for selecting one or more photos from the library
 *
 * Supports two workflows:
 * - Pre-return queueing inside `ReturnVehicleDialog` (files staged until return
 *   succeeds, then uploaded independently with per-file status & retry)
 * - Post-return / delayed attachment inside `ReturnVehicleDialog` (post-return
 *   step) and `MovementDetailDialog` ("Add photos" later), displaying persisted
 *   `VehicleFileRead` thumbnails via `VehicleFileThumb` / `VehicleFileViewer`.
 */

import { useId, useRef } from 'react'
import { AlertCircle, Camera, ImagePlus, Loader2, RotateCw, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import type { VehicleFileRead } from '@/lib/api'
import { cn } from '@/lib/utils'

import { IMAGE_ACCEPT, formatCount, type QueuedDamagePhoto } from '../vehicleUtils'
import { VehicleFileThumb } from './VehicleFileViewer'

function formatFileSize(bytes: number, language: string): string {
  const index = bytes < 1024 ? 0 : bytes < 1024 * 1024 ? 1 : 2
  return new Intl.NumberFormat(language, {
    style: 'unit',
    unit: ['byte', 'kilobyte', 'megabyte'][index],
    unitDisplay: 'short',
    maximumFractionDigits: 1,
    numberingSystem: 'latn',
  }).format(bytes / 1024 ** index)
}

interface Props {
  vehicleId: number
  persistedPhotos?: readonly VehicleFileRead[]
  queuedPhotos: readonly QueuedDamagePhoto[]
  onAddFiles: (files: File[]) => void
  onRemoveQueued: (localId: string) => void
  onRetryFailed?: () => void
  disabled?: boolean
  uploading?: boolean
  showControls?: boolean
  hint?: string
  emptyPersistedText?: string
}

export function DamagePhotoUploader({
  vehicleId,
  persistedPhotos = [],
  queuedPhotos,
  onAddFiles,
  onRemoveQueued,
  onRetryFailed,
  disabled = false,
  uploading = false,
  showControls = true,
  hint,
  emptyPersistedText,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const hintId = useId()
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const libraryInputRef = useRef<HTMLInputElement>(null)

  const failedCount = queuedPhotos.filter((item) => item.status === 'failed').length
  const controlsDisabled = disabled || uploading

  const handleFileList = (list: FileList | null): void => {
    if (!list || list.length === 0) return
    const selected = Array.from(list)
    if (selected.length > 0) {
      onAddFiles(selected)
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      {/* Persisted movement damage photos (authorized lightbox + download) */}
      {persistedPhotos.length > 0 ? (
        <div className="flex flex-wrap gap-2" role="list" aria-label={t('vehicles.movements.photos.savedListLabel')}>
          {persistedPhotos.map((photo) => (
            <div key={photo.id} role="listitem">
              <VehicleFileThumb
                vehicleId={vehicleId}
                file={photo}
                siblings={persistedPhotos}
                className="h-20 w-24"
                showLabel
              />
            </div>
          ))}
        </div>
      ) : emptyPersistedText ? (
        <p className="text-xs text-muted-foreground">{emptyPersistedText}</p>
      ) : null}

      {/* Phone-friendly camera capture + multi-select library controls */}
      {showControls && (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              disabled={controlsDisabled}
              onChange={(event) => {
                handleFileList(event.target.files)
                event.target.value = ''
              }}
            />
            <input
              ref={libraryInputRef}
              type="file"
              accept={`${IMAGE_ACCEPT},image/png,image/jpeg,image/webp`}
              multiple
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              disabled={controlsDisabled}
              onChange={(event) => {
                handleFileList(event.target.files)
                event.target.value = ''
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="pointer-coarse:min-h-[44px]"
              disabled={controlsDisabled}
              aria-describedby={hint ? hintId : undefined}
              onClick={() => cameraInputRef.current?.click()}
            >
              <Camera className="h-4 w-4" aria-hidden />
              {t('vehicles.movements.photos.takePhoto')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="pointer-coarse:min-h-[44px]"
              disabled={controlsDisabled}
              aria-describedby={hint ? hintId : undefined}
              onClick={() => libraryInputRef.current?.click()}
            >
              <ImagePlus className="h-4 w-4" aria-hidden />
              {t('vehicles.movements.photos.chooseFromLibrary')}
            </Button>
            {failedCount > 0 && onRetryFailed && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="pointer-coarse:min-h-[44px] border-destructive/40 text-destructive-text hover:bg-accent-soft"
                disabled={controlsDisabled}
                onClick={onRetryFailed}
              >
                <RotateCw className="h-3.5 w-3.5" aria-hidden />
                {t('vehicles.movements.photos.retryFailed', {
                  count: failedCount,
                  formattedCount: formatCount(failedCount),
                })}
              </Button>
            )}
          </div>
          {hint && (
            <p id={hintId} className="text-xs text-muted-foreground">
              {hint}
            </p>
          )}
        </div>
      )}

      {/* Pending / uploading / failed queue */}
      {queuedPhotos.length > 0 && (
        <ul
          className="flex flex-col gap-1.5"
          aria-label={t('vehicles.movements.photos.queuedListLabel')}
        >
          {queuedPhotos.map((item) => {
            const errorId = `${hintId}-err-${item.localId}`
            return (
              <li
                key={item.localId}
                className={cn(
                  'flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-xs',
                  item.status === 'failed'
                    ? 'border-destructive/50 bg-accent-soft/50'
                    : 'border-border bg-surface-raised',
                )}
              >
                {item.previewUrl ? (
                  <img
                    src={item.previewUrl}
                    alt={item.file.name}
                    className="h-10 w-12 shrink-0 rounded border border-hairline object-cover"
                  />
                ) : (
                  <span
                    className="flex h-10 w-12 shrink-0 items-center justify-center rounded border border-hairline bg-surface text-muted-foreground"
                    aria-hidden
                  >
                    <ImagePlus className="h-4 w-4" />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-foreground" dir="auto">
                    {item.file.name}
                  </p>
                  <p className="font-mono text-[0.68rem] text-muted-foreground">
                    <bdi>{formatFileSize(item.file.size, i18n.language)}</bdi>
                    {item.status === 'uploading' && (
                      <>
                        {' · '}
                        <span role="status" className="font-sans text-primary-text">
                          {t('vehicles.movements.photos.uploading')}
                        </span>
                      </>
                    )}
                    {item.status === 'queued' && (
                      <>
                        {' · '}
                        <span className="font-sans">
                          {t('vehicles.movements.photos.readyToUpload')}
                        </span>
                      </>
                    )}
                  </p>
                  {item.status === 'failed' && item.error && (
                    <p
                      id={errorId}
                      role="alert"
                      className="mt-0.5 flex items-center gap-1 text-[0.72rem] text-destructive-text"
                    >
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      <span>{item.error}</span>
                    </p>
                  )}
                </div>
                {item.status === 'uploading' ? (
                  <Loader2
                    className="h-4 w-4 shrink-0 animate-spin text-primary motion-reduce:animate-none"
                    aria-hidden
                  />
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={controlsDisabled}
                    aria-label={t('vehicles.movements.photos.removeQueued', {
                      name: item.file.name,
                    })}
                    aria-describedby={item.status === 'failed' ? errorId : undefined}
                    onClick={() => onRemoveQueued(item.localId)}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
