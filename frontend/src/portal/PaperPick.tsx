import { useEffect, useRef } from 'react'
import { Camera, FileText, FolderOpen } from 'lucide-react'

import { shrinkPhoto } from '@/lib/shrinkPhoto'
import { useTouchDevice } from '@/lib/useTouchDevice'

import { usePage } from './page'
import { BlobImage } from './parts'

export interface Picked {
  blob: Blob
  name: string
}

const isPdf = (file: Blob, name: string) => file.type === 'application/pdf' || /\.pdf$/i.test(name)

/** One paper: a photo taken now, or a picture or PDF already on the device. A portrait is a picture of the person. */
export function PaperPick({
  label,
  picked,
  onPick,
  portrait = false,
  onProcessing,
}: {
  label: string
  picked: Picked | null
  onPick: (picked: Picked) => void
  portrait?: boolean
  onProcessing?: (processing: boolean) => void
}) {
  const { s } = usePage()
  const touch = useTouchDevice()
  const latest = useRef(0)
  const mounted = useRef(true)
  const processing = useRef(false)
  const notify = useRef(onProcessing)
  const image = picked && !isPdf(picked.blob, picked.name) ? picked.blob : null

  useEffect(() => {
    notify.current = onProcessing
  }, [onProcessing])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (processing.current) {
        processing.current = false
        notify.current?.(false)
      }
    }
  }, [])

  const setProcessing = (value: boolean) => {
    if (processing.current === value) return
    processing.current = value
    notify.current?.(value)
  }

  const take = (file: File | undefined) => {
    if (!file) return
    const token = ++latest.current
    if (isPdf(file, file.name)) {
      setProcessing(false)
      onPick({ blob: file, name: file.name })
      return
    }
    setProcessing(true)
    void shrinkPhoto(file, 2000).then((blob) => {
      if (!mounted.current || token !== latest.current) return
      setProcessing(false)
      onPick({ blob, name: file.name })
    })
  }
  return (
    <div role="group" aria-label={label} className="space-y-3">
      <div aria-live="polite">
        {image && (
          <BlobImage
            blob={image}
            alt={s.photoAlt}
            className="max-h-72 w-full rounded-2xl border-2 border-border bg-surface object-contain"
          />
        )}
        {picked && !image && (
          <p className="flex items-center gap-3 rounded-2xl border-2 border-success/40 bg-success-soft p-4 font-semibold">
            <FileText className="size-7 shrink-0 text-success" aria-hidden />
            <bdi className="min-w-0 [overflow-wrap:anywhere]">{picked.name}</bdi>
          </p>
        )}
      </div>
      <div className={`grid gap-3 ${touch ? 'grid-cols-2' : ''}`}>
        {touch && (
          <PickButton
            Icon={Camera}
            label={image ? s.photoAgain : s.photoTake}
            of={label}
            camera={portrait ? 'user' : 'environment'}
            onFile={take}
          />
        )}
        <PickButton
          Icon={FolderOpen}
          label={portrait ? s.pictureChoose : picked ? s.fileOther : s.fileChoose}
          of={label}
          pdf={!portrait}
          onFile={take}
        />
      </div>
    </div>
  )
}

function PickButton({
  Icon,
  label,
  of,
  camera,
  pdf = false,
  onFile,
}: {
  Icon: typeof Camera
  label: string
  of: string
  camera?: 'user' | 'environment'
  pdf?: boolean
  onFile: (file: File | undefined) => void
}) {
  return (
    <label className="flex min-h-[3.5rem] cursor-pointer items-center justify-center gap-2 rounded-xl border-2 border-border-strong bg-surface px-3 py-2 text-center font-semibold leading-snug has-[:focus-visible]:ring-4 has-[:focus-visible]:ring-ring">
      <Icon className="size-6 shrink-0" aria-hidden />
      {label}
      <input
        type="file"
        aria-label={`${label}: ${of}`}
        // Naming JPEG makes an iPhone convert its own photo format.
        accept={pdf ? 'image/jpeg,image/png,application/pdf' : 'image/jpeg,image/png'}
        capture={camera}
        className="sr-only"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          onFile(file)
        }}
      />
    </label>
  )
}
