import { useEffect, useId, useRef, useState, type ChangeEvent } from 'react'
import { ImagePlus, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'

const MAX_IMAGES = 2
const MAX_BYTES = 2 * 1024 * 1024
const MAX_SOURCE_BYTES = 20 * 1024 * 1024
const MAX_PIXELS = 40_000_000
const MAX_DIMENSION = 12_000
const MAX_EDGE = 1600
const JPEG_PREFIX = 'data:image/jpeg;base64,'
const ACCEPT = 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp'

type Dimensions = [width: number, height: number]
type ImageIssue = 'invalid' | 'tooLarge' | 'limit'

class ImageSelectionError extends Error {
  readonly issue: ImageIssue

  constructor(issue: ImageIssue) {
    super(issue)
    this.issue = issue
  }
}

function checkSize(width: number, height: number): void {
  if (!width || !height) throw new ImageSelectionError('invalid')
  if (width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) {
    throw new ImageSelectionError('tooLarge')
  }
}

function jpegSize(view: DataView): Dimensions | undefined {
  for (let offset = 2; offset + 4 <= view.byteLength;) {
    if (view.getUint8(offset++) !== 0xff) break
    while (offset < view.byteLength && view.getUint8(offset) === 0xff) offset++
    if (offset + 3 > view.byteLength) break
    const marker = view.getUint8(offset++)
    if (marker === 0xda || marker === 0xd9) break
    const length = view.getUint16(offset)
    if (length < 2 || offset + length > view.byteLength) break
    if (marker === 0xe2 && length >= 6 && view.getUint32(offset + 2) === 0x4d504600) break // MPF
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length >= 8) return [view.getUint16(offset + 5), view.getUint16(offset + 3)]
      break
    }
    offset += length
  }
}

function pngSize(view: DataView): Dimensions | undefined {
  if (view.byteLength < 33 || view.getUint32(4) !== 0x0d0a1a0a
      || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return // IHDR
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  checkSize(width, height)
  for (let offset = 8; offset + 12 <= view.byteLength;) {
    const length = view.getUint32(offset)
    const chunk = view.getUint32(offset + 4)
    offset += 12 + length
    // APNG uses acTL/fcTL/fdAT, including when it declares just one frame.
    if (chunk === 0x6163544c || chunk === 0x6663544c || chunk === 0x66644154) break
    if (chunk === 0x49454e44 && length === 0 && offset === view.byteLength) return [width, height] // IEND
  }
}

function webpSize(view: DataView): Dimensions | undefined {
  if (view.byteLength < 20 || view.getUint32(8) !== 0x57454250
      || view.getUint32(4, true) + 8 !== view.byteLength) return // WEBP
  let canvas: Dimensions | undefined
  let frame: Dimensions | undefined
  let offset = 12
  while (offset + 8 <= view.byteLength) {
    const chunk = view.getUint32(offset)
    const length = view.getUint32(offset + 4, true)
    const start = offset + 8
    offset = start + length + (length & 1)
    if (offset > view.byteLength || chunk === 0x414e494d || chunk === 0x414e4d46) return // ANIM/ANMF
    if (chunk === 0x56503858) { // VP8X
      if (start !== 20 || length !== 10 || view.getUint8(start) & 2) return
      canvas = [(view.getUint32(start + 3, true) >>> 8) + 1, (view.getUint32(start + 6, true) >>> 8) + 1]
      checkSize(...canvas)
    } else if (chunk === 0x56503820) { // VP8
      if (frame || length < 10 || (view.getUint32(start + 2) & 0xffffff) !== 0x9d012a) return
      frame = [view.getUint16(start + 6, true) & 0x3fff, view.getUint16(start + 8, true) & 0x3fff]
    } else if (chunk === 0x5650384c) { // VP8L
      if (frame || length < 5 || view.getUint8(start) !== 0x2f) return
      const packed = view.getUint32(start + 1, true)
      frame = [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1]
    }
  }
  if (offset === view.byteLength && frame && (!canvas || (canvas[0] === frame[0] && canvas[1] === frame[1]))) return frame
}

async function inspectFile(file: File): Promise<void> {
  if (file.size < 4) throw new ImageSelectionError('invalid')
  if (file.size > MAX_SOURCE_BYTES) throw new ImageSelectionError('tooLarge')
  const view = new DataView(await file.arrayBuffer())
  const signature = view.getUint32(0)
  const size = signature === 0x89504e47 ? pngSize(view)
    : signature === 0x52494646 ? webpSize(view)
    : signature >>> 16 === 0xffd8 ? jpegSize(view)
    : undefined
  if (!size) throw new ImageSelectionError('invalid')
  checkSize(...size)
}

// The app targets ES2023, which predates Promise.withResolvers.
function jpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob?.size && blob.type === 'image/jpeg') resolve(blob)
      else reject(new ImageSelectionError('invalid'))
    }, 'image/jpeg', quality)
  })
}

function readPreview(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith(JPEG_PREFIX)) resolve(reader.result)
      else reject(new ImageSelectionError('invalid'))
    }
    reader.onerror = () => reject(new ImageSelectionError('invalid'))
    reader.readAsDataURL(blob)
  })
}

async function prepareImage(file: File, signal: AbortSignal): Promise<string> {
  await inspectFile(file)
  signal.throwIfAborted()
  const image = new Image()
  const url = URL.createObjectURL(file)
  const cancelDecode = () => image.removeAttribute('src')
  signal.addEventListener('abort', cancelDecode, { once: true })
  try {
    image.src = url
    await image.decode()
    signal.throwIfAborted()
    const { naturalWidth, naturalHeight } = image
    checkSize(naturalWidth, naturalHeight)
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new ImageSelectionError('invalid')
    try {
      let scale = Math.min(1, MAX_EDGE / Math.max(naturalWidth, naturalHeight))
      for (const quality of [0.88, 0.75, 0.75]) {
        canvas.width = Math.max(1, Math.round(naturalWidth * scale))
        canvas.height = Math.max(1, Math.round(naturalHeight * scale))
        context.fillStyle = '#fff'
        context.fillRect(0, 0, canvas.width, canvas.height)
        context.drawImage(image, 0, 0, canvas.width, canvas.height)
        const blob = await jpegBlob(canvas, quality)
        signal.throwIfAborted()
        if (blob.size <= MAX_BYTES) return await readPreview(blob)
        scale *= 0.75
      }
      throw new ImageSelectionError('tooLarge')
    } finally {
      canvas.width = 0
      canvas.height = 0
    }
  } finally {
    signal.removeEventListener('abort', cancelDecode)
    URL.revokeObjectURL(url)
  }
}

function ImageThumbnails({ images, offset = 0, onRemove, disabled }: {
  images: string[]
  offset?: number
  onRemove?: (index: number) => void
  disabled?: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [opened, setOpened] = useState<{ src: string; number: number } | null>(null)
  const openerRef = useRef<HTMLButtonElement | null>(null)
  const viewed = opened && images.includes(opened.src) ? opened : null
  return (
    <>
      <ul className="flex flex-wrap gap-3">
        {images.map((src, index) => {
          const number = offset + index + 1
          return (
            <li key={index} className="relative max-w-full">
              <button
                type="button"
                aria-haspopup="dialog"
                aria-label={t('feedback.images.view', { number })}
                className="block h-24 w-32 max-w-full cursor-zoom-in overflow-hidden rounded-md border border-border bg-surface-tinted hover:border-primary"
                onClick={(event) => {
                  openerRef.current = event.currentTarget
                  setOpened({ src, number })
                }}
              >
                <img src={src} alt="" className="size-full object-contain" />
              </button>
              {onRemove && (
                <Button
                  type="button"
                  variant="secondary"
                  size="icon-sm"
                  className="absolute end-1 top-1"
                  aria-label={t('feedback.images.remove', { number })}
                  disabled={disabled}
                  onClick={() => onRemove(index)}
                >
                  <X className="size-4" aria-hidden />
                </Button>
              )}
            </li>
          )
        })}
      </ul>
      <DialogRoot open={Boolean(viewed)} onOpenChange={(open) => { if (!open) setOpened(null) }}>
        <DialogContent
          aria-describedby={undefined}
          dir={i18n.dir()}
          returnFocusRef={openerRef}
          keyboardPosition="none"
          className="max-w-4xl"
        >
          <DialogHeader className="pe-16">
            <DialogTitle>{t('feedback.images.image', { number: viewed?.number ?? 1 })}</DialogTitle>
          </DialogHeader>
          {viewed && (
            <div className="min-h-0 overflow-auto bg-surface-tinted p-3">
              <img src={viewed.src} alt={t('feedback.images.image', { number: viewed.number })} className="mx-auto max-h-[70dvh] max-w-full object-contain" />
            </div>
          )}
        </DialogContent>
      </DialogRoot>
    </>
  )
}

export function FeedbackImages({ images }: { images: string[] }): React.JSX.Element | null {
  const { t } = useTranslation()
  const safeImages = images.filter((src) => src.startsWith(JPEG_PREFIX))
  if (!safeImages.length) return null
  return (
    <section aria-label={t('feedback.images.title')} className="space-y-2">
      <p className="text-sm font-medium text-foreground">{t('feedback.images.title')}</p>
      <ImageThumbnails images={safeImages} />
    </section>
  )
}

interface PickerProps {
  images: string[]
  onChange: (images: string[]) => void
  onBusyChange: (busy: boolean) => void
  disabled?: boolean
}

export function FeedbackImagePicker({ images, onChange, onBusyChange, disabled }: PickerProps): React.JSX.Element {
  const { t } = useTranslation()
  const hintId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const batch = useRef<{ controller: AbortController; finish: () => void } | null>(null)
  const [processing, setProcessing] = useState(false)
  const [pending, setPending] = useState<string[]>([])
  const [safe, setSafe] = useState(false)
  const [issue, setIssue] = useState<ImageIssue | null>(null)
  const freeSlots = MAX_IMAGES - images.length
  const choosingDisabled = disabled || processing || pending.length > 0 || freeSlots <= 0

  useEffect(() => () => {
    const active = batch.current
    batch.current = null
    active?.controller.abort()
    active?.finish()
  }, [])

  function finishBatch(): void {
    const active = batch.current
    batch.current = null
    active?.finish()
  }

  async function select(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.currentTarget
    const files = input.files
    if (!files?.length) return
    if (choosingDisabled || batch.current) {
      input.value = ''
      return
    }
    if (files.length > freeSlots) {
      input.value = ''
      setIssue('limit')
      return
    }
    const selected = Array.from(files)
    input.value = ''
    const controller = new AbortController()
    const { signal } = controller
    batch.current = { controller, finish: () => onBusyChange(false) }
    onBusyChange(true)
    setProcessing(true)
    setIssue(null)
    const prepared: string[] = []
    let selectionIssue: ImageIssue | null = null
    for (const file of selected) {
      try {
        const preview = await prepareImage(file, signal)
        if (signal.aborted) return
        prepared.push(preview)
      } catch (error) {
        if (signal.aborted) return
        selectionIssue ??= error instanceof ImageSelectionError ? error.issue : 'invalid'
      }
    }
    setProcessing(false)
    setPending(prepared)
    setIssue(selectionIssue)
    if (!prepared.length) finishBatch()
  }

  function removePending(index: number): void {
    setPending(pending.filter((_, i) => i !== index))
    setSafe(false)
    if (pending.length === 1) finishBatch()
  }

  function attach(): void {
    if (!safe || disabled || !pending.length || pending.length > freeSlots) return
    onChange([...images, ...pending])
    setPending([])
    setSafe(false)
    finishBatch()
  }

  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-sm font-medium text-foreground">{t('feedback.images.title')}</legend>
      <p id={hintId} className="text-xs text-muted-foreground">{t('feedback.images.hint')}</p>
      <input ref={inputRef} type="file" accept={ACCEPT} multiple={freeSlots > 1} hidden disabled={choosingDisabled} onChange={(event) => void select(event)} />
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-describedby={hintId}
        disabled={choosingDisabled}
        onClick={() => inputRef.current?.click()}
      >
        <ImagePlus className="size-4" aria-hidden />
        {t('feedback.images.choose')}
      </Button>
      {processing && <p role="status" className="text-sm text-muted-foreground">{t('feedback.images.processing')}</p>}
      {issue && <p role="alert" className="text-sm text-destructive-text">{t(`feedback.images.${issue}`)}</p>}
      {images.length > 0 && (
        <ImageThumbnails images={images} disabled={disabled || processing} onRemove={(index) => {
          onChange(images.filter((_, i) => i !== index))
          setIssue(null)
        }} />
      )}
      {pending.length > 0 && (
        <div className="space-y-2 rounded-md border border-border p-3">
          <p className="text-sm text-foreground">{t('feedback.images.review')}</p>
          <ImageThumbnails images={pending} offset={images.length} disabled={disabled} onRemove={removePending} />
          <label className="flex min-h-11 cursor-pointer items-start gap-2 py-2 text-sm text-foreground">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-primary"
              checked={safe}
              disabled={disabled}
              onChange={(event) => setSafe(event.target.checked)}
            />
            {t('feedback.images.privacy')}
          </label>
          <Button type="button" variant="secondary" size="sm" disabled={disabled || !safe} onClick={attach}>
            {t('feedback.images.attach')}
          </Button>
        </div>
      )}
    </fieldset>
  )
}
