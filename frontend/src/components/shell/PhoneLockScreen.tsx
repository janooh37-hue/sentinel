import { useLayoutEffect, useRef, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Lock, UserRound } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { useAuth } from '@/lib/authContext'
import { useVisualViewportInset } from '@/lib/useVisualViewportInset'

import { BrandWordmark } from './BrandWordmark'
import { LockPasswordForm, type LockPasswordActions } from './LockPasswordForm'

function keepControlInView(viewport: HTMLDivElement, control: HTMLElement): void {
  const visible = viewport.getBoundingClientRect()
  const rect = control.getBoundingClientRect()
  if (rect.top < visible.top || rect.bottom > visible.bottom) {
    control.scrollIntoView({ block: 'nearest' })
  }
}

export function PhoneLockScreen({ clock, ...unlock }: LockPasswordActions & {
  clock: ReactNode
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { user } = useAuth()
  const { viewportHeight, offsetTop } = useVisualViewportInset(true)
  const viewportRef = useRef<HTMLDivElement>(null)
  const isAr = i18n.language.startsWith('ar')
  // The lock needs an account cue, not the mailbox address, photo, or job details.
  const name = (isAr ? user?.name_ar : user?.name_en) || user?.name_en || user?.name_ar
  const account = name || user?.email.split('@', 1)[0] || t('appBar.account')

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    const focused = document.activeElement
    if (viewport && focused instanceof HTMLElement && viewport.contains(focused)) {
      keepControlInView(viewport, focused)
    }
  }, [viewportHeight, offsetTop])

  return (
    <div
      ref={viewportRef}
      className="phone-lock-viewport"
      style={{ blockSize: viewportHeight ?? undefined, insetBlockStart: offsetTop }}
      onFocusCapture={(event) => keepControlInView(event.currentTarget, event.target)}
    >
      <div className="phone-lock-screen">
        <header className="phone-lock-face">
          <div className="phone-lock-caption">
            <BrandWordmark tone="on-dark" className="phone-lock-wordmark" />
            <div className="phone-lock-status">
              <Lock aria-hidden="true" size={16} strokeWidth={1.7} />
              <Dialog.Title>{t('lockScreen.title')}</Dialog.Title>
            </div>
          </div>
          {clock}
        </header>
        <div className="phone-lock-access">
          <LockPasswordForm phone {...unlock}>
            <div className="phone-lock-account">
              <span className="phone-lock-account-icon" aria-hidden="true">
                <UserRound size={21} strokeWidth={1.7} />
              </span>
              <bdi>{account}</bdi>
            </div>
          </LockPasswordForm>
        </div>
      </div>
    </div>
  )
}
