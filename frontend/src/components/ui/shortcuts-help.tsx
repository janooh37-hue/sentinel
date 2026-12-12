import { useTranslation } from 'react-i18next'

import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { RECORD_SHORTCUTS, SHORTCUTS } from '@/lib/shortcutsContext'
import { useShortcutsContext } from '@/lib/useKeyboardShortcuts'

function comboLabel(combo: { ctrl?: true; key: string }, isMac: boolean): string {
  const modifier = combo.ctrl ? (isMac ? '⌘' : 'Ctrl') : ''
  const keyDisplay = combo.key === '/' ? '/' : combo.key.toUpperCase()
  return modifier ? `${modifier} + ${keyDisplay}` : keyDisplay
}

export function ShortcutsHelpDialog(): React.JSX.Element | null {
  const { t } = useTranslation()
  const { helpOpen, setHelpOpen, available } = useShortcutsContext()
  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

  if (!helpOpen) return null
  const records = RECORD_SHORTCUTS.filter(shortcut => available.has(shortcut.action))

  return (
    <DialogRoot open onOpenChange={setHelpOpen}>
      <DialogContent className="max-w-md">
        <DialogHeader className="pe-14">
          <DialogTitle>{t('shortcuts.title')}</DialogTitle>
          <DialogDescription>{t('shortcuts.subtitle')}</DialogDescription>
        </DialogHeader>
        <div className="overflow-y-auto px-4 pb-3">
          <ul className="divide-y divide-hairline">
            {SHORTCUTS.filter(s => available.has(s.action)).map(s => (
              <li key={s.action} className="flex items-center justify-between gap-3 py-2.5">
                <span className="text-sm">{t(s.labelKey)}</span>
                <Kbd>{comboLabel(s.combo, isMac)}</Kbd>
              </li>
            ))}
          </ul>
          {records.length > 0 && (
            <>
              <h4 className="mt-4 text-sm font-semibold text-muted-foreground">
                {t('shortcuts.records.group')}
              </h4>
              <ul className="divide-y divide-hairline">
                {records.map(s => (
                  <li key={s.action} className="flex items-center justify-between gap-3 py-2.5">
                    <span className="text-sm">{t(s.labelKey)}</span>
                    <span dir="ltr" className="flex items-center gap-1">
                      {s.keys.map(k => <Kbd key={k}>{k === 'Ctrl' && isMac ? '⌘' : k}</Kbd>)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </DialogContent>
    </DialogRoot>
  )
}
