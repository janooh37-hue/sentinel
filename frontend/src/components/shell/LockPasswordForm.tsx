import type { ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Eye, EyeOff, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export interface LockPasswordActions {
  password: string
  setPassword: (value: string) => void
  showPassword: boolean
  togglePassword: () => void
  error: string | null
  submitting: boolean
  onSubmitPassword: () => Promise<void>
  onSignOut: () => void
  idleSeconds: number
}

export function LockPasswordForm({
  children,
  phone = false,
  password,
  setPassword,
  showPassword,
  togglePassword,
  error,
  submitting,
  onSubmitPassword,
  onSignOut,
  idleSeconds,
}: LockPasswordActions & { children: ReactNode; phone?: boolean }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const prefix = phone ? 'phone-lock' : 'lock'
  const unlock = t('lockScreen.unlock')
  const submit = (
    <button
      className={`${prefix}-submit`}
      type="submit"
      disabled={!password || submitting}
      aria-busy={submitting || undefined}
      aria-label={phone ? undefined : unlock}
    >
      {submitting && (
        <Loader2 aria-hidden="true" className={phone ? 'motion-safe:animate-spin' : 'animate-spin'} />
      )}
      {phone ? unlock : !submitting && (
        <span aria-hidden="true">{i18n.language.startsWith('ar') ? '←' : '→'}</span>
      )}
    </button>
  )
  const idleNote = (
    <Dialog.Description asChild>
      <p className={`${prefix}-idle`}>
        {t('lockScreen.idleNote', { duration: t(`lockTimer.durations.${idleSeconds}`) })}
      </p>
    </Dialog.Description>
  )
  const signOut = (
    <button className={`${prefix}-signout`} type="button" onClick={onSignOut}>
      {t('lockScreen.signOut')}
    </button>
  )

  return (
    <form
      className={`${prefix}-unlock`}
      onSubmit={(event) => {
        event.preventDefault()
        if (password && !submitting) void onSubmitPassword()
      }}
    >
      {children}
      <label className={phone ? 'phone-lock-label' : 'sr-only'} htmlFor="lock-pwd">
        {t('lockScreen.password')}
      </label>
      <div className={`${prefix}-field`}>
        <input
          id="lock-pwd"
          data-lock-focus={phone ? undefined : ''}
          type={showPassword ? 'text' : 'password'}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          disabled={submitting}
          autoComplete="current-password"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint={phone ? 'go' : undefined}
          placeholder={phone ? undefined : t('lockScreen.password')}
          aria-describedby={error ? 'lock-pwd-error' : undefined}
        />
        <button
          className={`${prefix}-eye`}
          type="button"
          onClick={togglePassword}
          aria-label={t(showPassword ? 'lockScreen.hidePassword' : 'lockScreen.showPassword')}
        >
          {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        </button>
        {!phone && submit}
      </div>
      {error && (
        <p id="lock-pwd-error" className={`${prefix}-error`} role="alert">
          {error}
        </p>
      )}
      {phone && submit}
      {!phone && idleNote}
      {signOut}
      {phone && idleNote}
    </form>
  )
}
