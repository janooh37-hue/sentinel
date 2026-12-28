import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Send } from 'lucide-react'

import { SigningManagerSelect } from '@/components/books/SigningManagerSelect'
import { useSigningManagers } from '@/components/books/useSigningManagers'
import { Button } from '@/components/ui/button'

interface Props {
  /** The permit's manager, offered first. */
  managerId: number | null
  pending: boolean
  onSend: (managerId: number) => void
  onCancel: () => void
}

/** Choose who signs a permit's letter, then send it to them. */
export function SendForApprovalPanel({ managerId, pending, onSend, onCancel }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const { canRoute } = useSigningManagers()
  const [picked, setPicked] = useState(managerId)
  const panel = useRef<HTMLElement>(null)
  useEffect(() => {
    // The button that opens the panel is in the footer; the panel is at the top.
    panel.current?.scrollIntoView?.({ block: 'nearest' })
  }, [])
  const ready = picked !== null && canRoute(picked)
  return (
    <section
      ref={panel}
      aria-label={t('permits.detail.sendForApproval')}
      className="flex flex-col gap-2 rounded-lg border border-border p-3"
    >
      <SigningManagerSelect
        label={t('books.approval.signingManager')}
        value={picked}
        onChange={setPicked}
        disabled={pending}
        unroutableHint={t('permits.detail.chooseSigner')}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button
          type="button"
          disabled={!ready || pending}
          onClick={() => {
            if (ready) onSend(picked)
          }}
        >
          <Send className="me-1.5 h-4 w-4" aria-hidden />
          {t('permits.detail.sendToSigner')}
        </Button>
      </div>
    </section>
  )
}
