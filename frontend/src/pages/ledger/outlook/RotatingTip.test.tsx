import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import i18n, { loadLanguage } from '@/lib/i18n'
import ar from '@/locales/ar.json'
import en from '@/locales/en.json'

import { RotatingTip } from './RotatingTip'

afterEach(async () => {
  await i18n.changeLanguage('en')
})

describe.each([
  ['en', en.ledger.outlook.tips],
  ['ar', ar.ledger.outlook.tips],
] as const)('tips from the %s bundle as the app loads it', (lang, tips) => {
  it('shows the first tip and one dot for each', async () => {
    // The setup file registered the bundle; drop it so the app's loader adds it.
    i18n.removeResourceBundle(lang, 'translation')
    await loadLanguage(lang)
    await i18n.changeLanguage(lang)
    render(<RotatingTip />)
    expect(screen.getByText(tips[0], { exact: false })).toBeInTheDocument()
    expect(screen.getAllByTestId('tip-dot')).toHaveLength(tips.length)
  })
})
