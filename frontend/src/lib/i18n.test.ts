import { fireEvent, render, screen } from '@testing-library/react'
import type * as I18next from 'i18next'
import { createElement } from 'react'
import { setI18n } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n, { loadLanguage, setLanguage } from '@/lib/i18n'
import { loadVehicleFinesReportPage } from '@/lib/routeLoaders'
import ar from '@/locales/ar.json'

/** The setup file registers both bundles; these tests start the way the app does. */
beforeEach(async () => {
  await i18n.changeLanguage('en')
  // An English session holds English only, whatever the previous test removed.
  await loadLanguage('en')
  i18n.removeResourceBundle('ar', 'translation')
})

afterEach(async () => {
  vi.doUnmock('@/locales/ar.json')
  vi.doUnmock('i18next')
  setI18n(i18n)
  vi.restoreAllMocks()
  await i18n.changeLanguage('en')
})

describe('lazy language bundles', () => {
  it('switches only once the other language has arrived', async () => {
    setLanguage('ar')
    expect(i18n.language).toBe('en')
    await vi.waitFor(() => expect(i18n.language).toBe('ar'))
    expect(i18n.t('common.cancel')).toBe('إلغاء')
    expect(document.documentElement.dir).toBe('rtl')
  })

  it('keeps the current language and says so when the download fails', async () => {
    vi.resetModules()
    vi.doMock('@/locales/ar.json', () => {
      throw new Error('offline')
    })
    // Dynamic: these have to be loaded after the mock, against a fresh module graph.
    const { toast } = await import('@/lib/toast')
    const error = vi.spyOn(toast, 'error')
    const fresh = await import('@/lib/i18n')
    fresh.setLanguage('ar')
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(i18n.t('common.loadError')))
    expect(i18n.language).toBe('en')
    expect(document.documentElement.dir).toBe('ltr')
  })

  it('prints Arabic, not a key, for a count whose plural form is not spelled out', async () => {
    i18n.removeResourceBundle('en', 'translation')
    setLanguage('ar')
    await vi.waitFor(() => expect(i18n.language).toBe('ar'))
    for (const count of [0, 2, 3, 11]) {
      expect(i18n.t('vehicles.insuranceAttentionNotice', { count })).toBe(
        `${count} مركبات نشطة تحتاج إلى مراجعة التأمين.`,
      )
    }
    // A form the file does spell out still wins over `_other`.
    expect(i18n.t('dutyLocations.transfer.subtitle', { count: 2 })).not.toContain('2')
  })

  it('ends in English when the toggle is pressed twice during a slow download', async () => {
    let arrive = (): void => {}
    // Executor form: this tsconfig's lib predates Promise.withResolvers.
    const download = new Promise<void>((done) => {
      arrive = done
    })
    vi.resetModules()
    vi.doMock('@/locales/ar.json', async () => {
      await download
      return { default: ar }
    })
    // Dynamic: these have to be loaded after the mock, against a fresh module graph.
    const fresh = await import('@/lib/i18n')
    const { LanguageToggle } = await import('@/components/shell/LanguageToggle')
    render(createElement(LanguageToggle))
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(screen.getByRole('button'))
    arrive()
    // Resolves once the download and the switch queued on it have both run.
    await vi.dynamicImportSettled()
    expect(i18n.hasResourceBundle('ar', 'translation')).toBe(true)
    expect(fresh.default.language).toBe('en')
    expect(localStorage.getItem('gssg.lang')).toBe('en')
  })

  it('reads a browser set to ar-AE, with no saved choice, as Arabic', async () => {
    localStorage.removeItem('gssg.lang')
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ar-AE'])
    vi.resetModules()
    // A fresh instance: the shared one already has a language and would not detect.
    vi.doMock('i18next', async () => {
      const actual = await vi.importActual<typeof I18next>('i18next')
      return { default: actual.createInstance() }
    })
    const fresh = await import('@/lib/i18n')
    expect(fresh.default.language).toBe('ar')
    expect(document.documentElement.dir).toBe('rtl')
  })

  it('lays out a regional Arabic tag right to left', async () => {
    await i18n.changeLanguage('ar-AE')
    expect(document.documentElement.dir).toBe('rtl')
  })

  it('brings both languages with a page that prints an Arabic paper', async () => {
    expect(i18n.hasResourceBundle('ar', 'translation')).toBe(false)
    await loadVehicleFinesReportPage()
    expect(i18n.hasResourceBundle('ar', 'translation')).toBe(true)
    expect(i18n.t('vehicles.finesReport', { lng: 'ar' })).toMatch(/[\u0600-\u06FF]/)
  })
})
