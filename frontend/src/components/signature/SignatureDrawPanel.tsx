/**
 * SignatureDrawPanel — shared draw-pad block for employee signatures.
 *
 * Used by the on-form EmployeeSignatureCard (no-signature state + Replace
 * mode) and the profile signature manager. Emits a PNG data URL via onUse;
 * the caller decides what "use" means (bind to the form, upload, both).
 */
import { useCallback, useRef, useState } from 'react'
import SignatureCanvas from 'react-signature-canvas'
import { useTranslation } from 'react-i18next'
import { ScanLine } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { SIGNATURE_PEN } from '@/components/signature/penConfig'
import { ScanSignatureDialog } from '@/components/signature/ScanSignatureDialog'

export interface SignatureDrawPanelProps {
  onUse: (dataUrl: string, saveToProfile: boolean) => void | Promise<void>
  /** Show the "Save to profile" toggle (default true, starts ticked). */
  showSaveToProfile?: boolean
  onCancel?: () => void
  busy?: boolean
}

export function SignatureDrawPanel({
  onUse,
  showSaveToProfile = true,
  onCancel,
  busy = false,
}: SignatureDrawPanelProps): React.JSX.Element {
  const { t } = useTranslation()
  const padRef = useRef<SignatureCanvas | null>(null)
  const scanTriggerRef = useRef<HTMLButtonElement | null>(null)
  const [width, setWidth] = useState(0)
  const [saveToProfile, setSaveToProfile] = useState(true)
  const [scanOpen, setScanOpen] = useState(false)

  // Callback-ref ResizeObserver — same proven pattern as SignatureField.
  // Rewires the instant the wrapper DOM node changes, which a one-shot
  // useEffect misses when the node is swapped (e.g. Replace mode flip).
  const observerRef = useRef<ResizeObserver | null>(null)
  const setWrapRef = useCallback((node: HTMLDivElement | null) => {
    observerRef.current?.disconnect()
    observerRef.current = null
    if (!node) {
      setWidth(0)
      return
    }
    // Seed width synchronously so the canvas can mount on the same paint.
    setWidth(Math.floor(node.getBoundingClientRect().width))
    const ro = new ResizeObserver((entries) => {
      setWidth(Math.floor(entries[0]?.contentRect.width ?? 0))
    })
    ro.observe(node)
    observerRef.current = ro
  }, [])

  const save = (): void => {
    const pad = padRef.current
    if (!pad || pad.isEmpty()) return
    void Promise.resolve()
      .then(() =>
        onUse(
          pad.getCanvas().toDataURL('image/png'),
          showSaveToProfile ? saveToProfile : false,
        ),
      )
      .catch(() => {
        // Callers surface upload errors themselves; swallow here to avoid unhandled rejections.
      })
  }

  const clear = (): void => {
    padRef.current?.clear()
  }

  return (
    <div className="space-y-2.5">
      <div
        ref={setWrapRef}
        className="w-full overflow-hidden rounded-md border border-dashed border-border-strong bg-surface-raised"
      >
        {width > 0 && (
          <SignatureCanvas
            ref={padRef}
            {...SIGNATURE_PEN}
            canvasProps={{
              width,
              height: 160,
              'aria-label': t('empSig.drawHint'),
            }}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" onClick={save} disabled={busy}>
          {t('empSig.save')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={clear}
          disabled={busy}
        >
          {t('empSig.clear')}
        </Button>
        <Button
          ref={scanTriggerRef}
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => setScanOpen(true)}
          disabled={busy}
        >
          <ScanLine className="h-3.5 w-3.5" aria-hidden />
          {t('empSig.upload')}
        </Button>
        {showSaveToProfile && (
          <label className="ms-auto flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={saveToProfile}
              onChange={(e) => setSaveToProfile(e.target.checked)}
              className="h-3.5 w-3.5 accent-primary"
              aria-label={t('empSig.saveToProfile')}
            />
            {t('empSig.saveToProfile')}
          </label>
        )}
        {onCancel && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCancel}
            className={showSaveToProfile ? '' : 'ms-auto'}
            disabled={busy}
          >
            {t('empSig.cancel')}
          </Button>
        )}
      </div>
      <ScanSignatureDialog
        open={scanOpen}
        onOpenChange={setScanOpen}
        returnFocusRef={scanTriggerRef}
        onUse={(dataUrl) => onUse(dataUrl, showSaveToProfile ? saveToProfile : false)}
      />
    </div>
  )
}
