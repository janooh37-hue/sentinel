import { useEffect } from 'react'
import { Camera, FileText, FolderOpen } from 'lucide-react'

import { shrinkPhoto } from '@/lib/shrinkPhoto'
import { useTouchDevice } from '@/lib/useTouchDevice'

import { usePage } from './page'

export interface Picked {
  blob: Blob
  name: string
  /** Set for a photo, which can be shown. */
  url: string | null
}

const isPdf = (file: File) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name)

/** One paper: a photo taken now, or a picture or PDF already on the device. A portrait is a picture of the person. */
export function PaperPick({
  label,
  picked,
  onPick,
  portrait = false,
}: {
  label: string
  picked: Picked | null
  onPick: (picked: Picked) => void
  portrait?: boolean
}) {
  const { s } = usePage()
  const touch = useTouchDevice()
  useEffect(() => () => {
    if (picked?.url) URL.revokeObjectURL(picked.url)
  }, [picked])

  const take = (file: File | undefined) => {
    if (!file) return
    if (isPdf(file)) onPick({ blob: file, name: file.name, url: null })
    else void shrinkPhoto(file, 2000).then((blob) => onPick({ blob, name: file.name, url: URL.createObjectURL(blob) }))
  }
  return (
    <div role="group" aria-label={label} className="space-y-3">
      <div aria-live="polite">
        {picked?.url && (
          <img
            src={picked.url}
            alt={s.photoAlt}
            className="max-h-72 w-full rounded-2xl border-2 border-border bg-surface object-contain"
          />
        )}
        {picked && !picked.url && (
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
            label={picked?.url ? s.photoAgain : s.photoTake}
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
