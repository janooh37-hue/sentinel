/**
 * ProfilePdfUploadDialog — file one or more existing PDFs directly into an
 * employee's profile (`profile_pdfs` vault bucket).
 *
 * Each selected PDF gets an editable document name prefilled from its original
 * filename stem, with `.pdf` kept automatic. Succeeded files lock in place so
 * retrying after a partial failure never duplicates already-filed uploads.
 */

import { useQueryClient } from '@tanstack/react-query'
import { AlertCircle, CheckCircle2, FileUp, Loader2, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogRoot,
} from '@/components/ui/dialog'
import { api, apiErrorMessage } from '@/lib/api'
import { cn } from '@/lib/utils'

import {
  hasInvalidPathTokens,
  isPdfFilename,
  MAX_PROFILE_PDF_BYTES,
  PROFILE_PDF_KIND,
  resolveFiledPdfName,
  stripPdfExtension,
} from './profilePdfNaming'

interface QueuedPdf {
  id: string
  file: File
  originalName: string
  /** Editable document stem (prefilled from original filename without .pdf). */
  name: string
  status: 'pending' | 'uploading' | 'done' | 'error'
  error?: string
  savedFilename?: string
}

export interface ProfilePdfUploadDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  employeeId: string
  employeeName: string
  returnFocusRef?: React.RefObject<HTMLElement | null>
  onUploaded: (filedCount: number) => void
}

export function ProfilePdfUploadDialog({
  open,
  onOpenChange,
  employeeId,
  employeeName,
  returnFocusRef,
  onUploaded,
}: ProfilePdfUploadDialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const nextIdRef = useRef(0)
  const mountedRef = useRef(true)
  const employeeIdRef = useRef(employeeId)
  const idPrefix = useId()

  const [queue, setQueue] = useState<QueuedPdf[]>([])
  const [pickError, setPickError] = useState<string | null>(null)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [isUploading, setIsUploading] = useState(false)
  const [isDragging, setIsDragging] = useState(false)

  useEffect(() => {
    employeeIdRef.current = employeeId
  }, [employeeId])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const resetState = (): void => {
    setQueue([])
    setPickError(null)
    setBatchError(null)
    setIsDragging(false)
    if (fileInputRef.current) {
      fileInputRef.current.value = ''
    }
  }

  const handleOpenChange = (nextOpen: boolean): void => {
    if (!nextOpen && isUploading) return
    if (!nextOpen) resetState()
    onOpenChange(nextOpen)
  }

  const acceptFiles = (files: FileList | File[] | null): void => {
    if (!files || files.length === 0) return
    const list = Array.from(files)
    const accepted: QueuedPdf[] = []
    let rejectedNonPdf = false
    let rejectedEmpty = false
    let rejectedTooLarge = false

    for (const file of list) {
      if (!isPdfFilename(file.name)) {
        rejectedNonPdf = true
        continue
      }
      if (file.size === 0) {
        rejectedEmpty = true
        continue
      }
      if (file.size > MAX_PROFILE_PDF_BYTES) {
        rejectedTooLarge = true
        continue
      }
      nextIdRef.current += 1
      accepted.push({
        id: `${idPrefix}-${nextIdRef.current}`,
        file,
        originalName: file.name,
        name: stripPdfExtension(file.name),
        status: 'pending',
      })
    }

    if (rejectedNonPdf) {
      setPickError(t('employee.docs.upload.invalidPdfOnly'))
    } else if (rejectedEmpty) {
      setPickError(t('employee.docs.errors.emptyFile'))
    } else if (rejectedTooLarge) {
      setPickError(t('employee.docs.errors.fileTooLarge'))
    } else {
      setPickError(null)
    }

    if (accepted.length > 0) {
      setBatchError(null)
      setQueue((prev) => [...prev, ...accepted])
    }
  }

  const updateItemName = (id: string, value: string): void => {
    setQueue((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              name: value,
              ...(item.status === 'error' ? { error: undefined } : {}),
            }
          : item,
      ),
    )
  }

  const removeItem = (id: string): void => {
    if (isUploading) return
    setQueue((prev) => prev.filter((item) => item.id !== id))
    setBatchError(null)
  }

  const actionableItems = queue.filter(
    (item) => item.status === 'pending' || item.status === 'error',
  )
  const hasFailedOnly =
    actionableItems.length > 0 && actionableItems.every((item) => item.status === 'error')
  const hasInvalidName = actionableItems.some((item) => hasInvalidPathTokens(item.name))
  const canSubmit = !isUploading && actionableItems.length > 0 && !hasInvalidName

  const handleSubmit = async (): Promise<void> => {
    if (!canSubmit) return
    const targetEmployeeId = employeeId
    const toUpload = queue.filter((item) => item.status === 'pending' || item.status === 'error')
    if (toUpload.length === 0) return

    setIsUploading(true)
    setPickError(null)
    setBatchError(null)

    let succeeded = 0
    let failed = 0

    for (const item of toUpload) {
      if (!mountedRef.current || employeeIdRef.current !== targetEmployeeId) {
        break
      }
      setQueue((prev) =>
        prev.map((entry) =>
          entry.id === item.id ? { ...entry, status: 'uploading', error: undefined } : entry,
        ),
      )

      const targetName = resolveFiledPdfName(item.originalName, item.name)
      try {
        const saved = await api.uploadVaultFile(
          targetEmployeeId,
          PROFILE_PDF_KIND,
          item.file,
          targetName,
        )
        succeeded += 1
        if (mountedRef.current && employeeIdRef.current === targetEmployeeId) {
          setQueue((prev) =>
            prev.map((entry) =>
              entry.id === item.id
                ? { ...entry, status: 'done', savedFilename: saved.filename, error: undefined }
                : entry,
            ),
          )
        }
      } catch (err) {
        failed += 1
        const message = apiErrorMessage(err)
        if (mountedRef.current && employeeIdRef.current === targetEmployeeId) {
          setQueue((prev) =>
            prev.map((entry) =>
              entry.id === item.id ? { ...entry, status: 'error', error: message } : entry,
            ),
          )
        }
      }
    }

    if (succeeded > 0) {
      await qc.invalidateQueries({ queryKey: ['vault', targetEmployeeId] })
    }

    if (!mountedRef.current || employeeIdRef.current !== targetEmployeeId) {
      return
    }

    setIsUploading(false)

    if (failed === 0 && succeeded > 0) {
      resetState()
      onOpenChange(false)
      onUploaded(succeeded)
      return
    }

    if (failed > 0) {
      setBatchError(
        succeeded > 0
          ? t('employee.docs.upload.partialFailure', { succeeded, failed })
          : t('employee.docs.upload.allFailed', { count: failed }),
      )
    }
  }

  return (
    <DialogRoot open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="max-w-lg max-md:overflow-y-auto"
        hideClose={isUploading}
        returnFocusRef={returnFocusRef}
        onEscapeKeyDown={(e) => {
          if (isUploading) e.preventDefault()
        }}
        onPointerDownOutside={(e) => {
          if (isUploading) e.preventDefault()
        }}
      >
        <DialogHeader className="max-md:pe-[66px]">
          <DialogTitle className="text-base">{t('employee.docs.upload.title')}</DialogTitle>
          <DialogDescription className="max-md:wrap-anywhere">
            {t('employee.docs.upload.destinationPrefix', { name: employeeName })}{' '}
            <bdi dir="ltr" className="font-mono font-medium text-foreground">
              {employeeId}
            </bdi>
            {' · '}
            {t('employee.docs.upload.destinationNote')}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4 max-md:flex-none max-md:overflow-visible max-md:wrap-anywhere">
          {/* Drop zone + file picker */}
          <div
            onDragOver={(e) => {
              e.preventDefault()
              if (!isUploading) setIsDragging(true)
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault()
              setIsDragging(false)
              if (!isUploading) acceptFiles(e.dataTransfer.files)
            }}
            className={cn(
              'flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-4 py-6 text-center transition-colors',
              isDragging
                ? 'border-primary bg-primary/5'
                : 'border-border bg-surface-tinted/60',
            )}
          >
            <Button
              type="button"
              variant="secondary"
              disabled={isUploading}
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[44px] max-md:h-auto max-md:max-w-full max-md:py-2 max-md:leading-snug max-md:whitespace-normal"
            >
              <FileUp className="h-4 w-4" aria-hidden />
              {t('employee.docs.upload.choose')}
            </Button>
            <p className="text-xs text-muted-foreground">
              {t('employee.docs.upload.dropHint')}
            </p>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".pdf,application/pdf"
              aria-label={t('employee.docs.upload.choose')}
              className="sr-only"
              onChange={(e) => {
                acceptFiles(e.target.files)
                e.target.value = ''
              }}
            />
          </div>

          {pickError && (
            <p role="alert" className="flex items-start gap-2 text-xs font-medium text-destructive">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>{pickError}</span>
            </p>
          )}

          {batchError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-xs font-medium text-destructive"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>{batchError}</span>
            </div>
          )}

          {/* Selected files queue with per-file editable document name */}
          {queue.length > 0 && (
            <ul className="space-y-3" aria-label={t('employee.docs.upload.queueLabel')}>
              {queue.map((item) => {
                const inputId = `${item.id}-name`
                const pathError =
                  item.status !== 'done' && hasInvalidPathTokens(item.name)
                    ? t('employee.docs.errors.badFilename')
                    : null
                const rowError = pathError ?? item.error

                return (
                  <li
                    key={item.id}
                    data-testid="pdf-queue-item"
                    className={cn(
                      'rounded-xl border p-3 transition-colors',
                      item.status === 'done'
                        ? 'border-success/30 bg-success-soft/40'
                        : rowError
                          ? 'border-destructive/40 bg-destructive/5'
                          : 'border-hairline bg-surface',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <label
                        htmlFor={inputId}
                        className="text-xs font-semibold text-foreground"
                      >
                        {t('employee.docs.upload.documentName')}
                      </label>
                      {item.status === 'done' ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-[0.72em] font-semibold text-success">
                          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
                          {t('employee.docs.upload.itemFiled')}
                        </span>
                      ) : item.status === 'uploading' ? (
                        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                          {t('employee.docs.upload.uploading')}
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={isUploading}
                          onClick={() => removeItem(item.id)}
                          aria-label={t('employee.docs.upload.removeFile', {
                            name: item.originalName,
                          })}
                          className="-me-1 -mt-1 inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-40 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] max-md:min-h-11 max-md:min-w-11"
                        >
                          <X className="h-4 w-4" aria-hidden />
                        </button>
                      )}
                    </div>

                    <div className="mt-1.5 flex items-stretch overflow-hidden rounded-lg border border-border bg-background focus-within:ring-2 focus-within:ring-primary/30">
                      <input
                        id={inputId}
                        type="text"
                        dir="auto"
                        value={item.name}
                        disabled={isUploading || item.status === 'done'}
                        aria-invalid={Boolean(rowError)}
                        onChange={(e) => updateItemName(item.id, e.target.value)}
                        className="min-h-[40px] min-w-0 flex-1 bg-transparent px-3 py-1.5 text-sm text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-65 pointer-coarse:min-h-[44px] pointer-coarse:text-base"
                      />
                      <span
                        dir="ltr"
                        aria-hidden="true"
                        className="flex shrink-0 items-center border-s border-border bg-surface-tinted px-2.5 font-mono text-xs font-medium text-muted-foreground select-none"
                      >
                        .pdf
                      </span>
                    </div>

                    <div className="mt-1.5 text-xs text-muted-foreground">
                      <span>{t('employee.docs.upload.originalFile')} </span>
                      <bdi dir="auto" className="break-all font-medium text-foreground/80">
                        {item.originalName}
                      </bdi>
                    </div>

                    {item.status === 'done' && item.savedFilename && (
                      <div className="mt-1 text-xs text-success">
                        <span>{t('employee.docs.upload.filedAs')} </span>
                        <bdi dir="auto" className="break-all font-medium">
                          {item.savedFilename}
                        </bdi>
                      </div>
                    )}

                    {rowError && (
                      <p role="alert" className="mt-1.5 text-xs font-medium text-destructive">
                        {rowError}
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <div className="flex flex-none items-center justify-end gap-2 border-t border-border px-4 py-3 max-md:flex-wrap max-md:[&>button]:h-auto max-md:[&>button]:max-w-full max-md:[&>button]:py-2 max-md:[&>button]:leading-snug max-md:[&>button]:whitespace-normal">
          <Button
            type="button"
            variant="secondary"
            disabled={isUploading}
            onClick={() => handleOpenChange(false)}
            className="min-h-[44px]"
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            onClick={() => {
              void handleSubmit()
            }}
            className="min-h-[44px]"
          >
            {isUploading && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            {isUploading
              ? t('employee.docs.upload.filing')
              : hasFailedOnly
                ? t('employee.docs.upload.retryFailed')
                : t('employee.docs.upload.submit')}
          </Button>
        </div>
      </DialogContent>
    </DialogRoot>
  )
}
