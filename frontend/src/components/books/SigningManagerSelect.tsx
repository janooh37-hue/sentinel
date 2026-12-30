import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'
import { SignerListError } from './SignerListError'
import type { SigningManager } from './useSigner'

interface Props {
  label: string
  signer: SigningManager
  disabled?: boolean
  /** The paper goes on without a signer only if it never had one. */
  required?: boolean
  /** Shown while the choice has no login account, so no one would receive the letter. */
  unroutableHint?: string
}

/** The one signing-manager list used where a letter is issued, renewed or sent. */
export function SigningManagerSelect({ label, signer, disabled, required = false, unroutableHint }: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const noteId = useId()
  const isAr = i18n.language.startsWith('ar')
  const problem = signer.dropped
    ? t('application.signerDropped')
    : required && signer.missing
      ? t('books.word.managerRequired')
      : undefined
  const hint = !signer.failed && !signer.canRoute ? unroutableHint : undefined
  return (
    <div className="flex flex-col gap-1.5">
      <label className="flex flex-col gap-1.5">
        <span className="text-xs text-muted-foreground">{label}</span>
        <select
          className={cn(
            'h-11 w-full min-w-0 rounded-md border border-input bg-surface px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 md:h-9',
            problem && 'border-destructive',
          )}
          value={signer.options.some((manager) => manager.id === signer.value) ? String(signer.value) : ''}
          disabled={disabled}
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem || hint ? noteId : undefined}
          onChange={(event) => signer.choose(event.target.value ? Number(event.target.value) : null)}
        >
          <option value="">—</option>
          {signer.options.map((manager) => (
            <option key={manager.id} value={manager.id}>
              {(isAr ? manager.name_ar || manager.name_en : manager.name_en || manager.name_ar) ??
                manager.title ??
                String(manager.id)}
            </option>
          ))}
        </select>
      </label>
      <SignerListError list={signer} />
      {(problem || hint) && (
        <p id={noteId} className={cn('text-xs', problem ? 'text-destructive' : 'text-warning')}>
          {problem ?? hint}
        </p>
      )}
    </div>
  )
}
