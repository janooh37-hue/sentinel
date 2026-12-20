import { useEffect, useRef, useState } from 'react'
import { RotateCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { previewBarClass, previewToolClass, ZoomTools } from './PreviewControls'
import { assertImageSize, type ImageInfo } from './previewImage'
import { PreviewError, type PreviewFailure } from './previewFormats'
import { usePreviewSize } from './usePreviewSize'

export default function ImagePreview({ blob, info, name, onReady, onError }: {
  blob: Blob
  info: ImageInfo
  name: string
  onReady: () => void
  onError: (reason: PreviewFailure) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const container = useRef<HTMLDivElement>(null)
  const frame = usePreviewSize(container)
  const [url, setUrl] = useState<string>()
  const [size, setSize] = useState(info)
  const [rotation, setRotation] = useState(0)
  const [zoom, setZoom] = useState(1)
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null)

  useEffect(() => {
    // The type comes from the validated header, not the untrusted supplied MIME.
    const objectUrl = URL.createObjectURL(blob.type === info.mime ? blob : blob.slice(0, blob.size, info.mime))
    // eslint-disable-next-line react-hooks/set-state-in-effect -- The DOM owns this URL until cleanup.
    setUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [blob, info.mime])

  const sideways = rotation % 180 !== 0
  const fullWidth = sideways ? size.height : size.width
  const fullHeight = sideways ? size.width : size.height
  const fitScale = Math.min(1, Math.max(1, frame.width - 24) / fullWidth, Math.max(1, frame.height - 24) / fullHeight)
  const scale = fitScale * zoom
  const width = Math.max(1, Math.round(fullWidth * scale))
  const height = Math.max(1, Math.round(fullHeight * scale))

  return (
    <>
      <div className={previewBarClass}>
        <ZoomTools zoom={zoom} onZoom={setZoom} onFit={() => setZoom(1)}>
          <button type="button" className={previewToolClass} onClick={() => setRotation((value) => (value + 90) % 360)} aria-label={t('ledger.viewer.rotate')} title={t('ledger.viewer.rotate')}><RotateCw aria-hidden /><span className="hidden sm:inline">{t('ledger.viewer.rotate')}</span></button>
        </ZoomTools>
        <bdi className="ms-auto shrink-0 text-xs tabular-nums text-muted-foreground" dir="ltr">{size.width} × {size.height}</bdi>
      </div>
      <div
        ref={container}
        dir="ltr"
        aria-label={t('ledger.viewer.image')}
        role="region"
        tabIndex={0}
        className="min-h-0 flex-1 overflow-auto overscroll-contain"
        onPointerDown={(event) => {
          const el = event.currentTarget
          if (event.pointerType !== 'mouse' || event.button !== 0 || (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)) return
          drag.current = { x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop }
          el.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          const start = drag.current
          if (!start) return
          event.currentTarget.scrollLeft = start.left + start.x - event.clientX
          event.currentTarget.scrollTop = start.top + start.y - event.clientY
        }}
        onLostPointerCapture={() => { drag.current = null }}
      >
        <div className="grid h-max min-h-full w-max min-w-full place-items-center p-3">
          <div className="relative" style={{ width, height }}>
            {url && <img
              src={url}
              alt={name}
              draggable={false}
              className="absolute left-1/2 top-1/2 max-w-none select-none"
              style={{ width: sideways ? height : width, height: sideways ? width : height, transform: `translate(-50%, -50%) rotate(${rotation}deg)` }}
              onLoad={(event) => {
                const { naturalWidth, naturalHeight } = event.currentTarget
                try {
                  assertImageSize(naturalWidth, naturalHeight)
                  // Use the browser's decoded orientation for EXIF-rotated JPEGs.
                  setSize({ ...info, width: naturalWidth, height: naturalHeight })
                  onReady()
                } catch (error) {
                  onError(error instanceof PreviewError ? error.reason : 'invalid')
                }
              }}
              onError={() => onError('invalid')}
            />}
          </div>
        </div>
      </div>
    </>
  )
}
