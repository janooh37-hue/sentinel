import { afterEach, expect, it } from 'vitest'
import { applyTheme, DARK_THEME_COLOR, LIGHT_THEME_COLOR } from './theme'

afterEach(() => {
  document.querySelector('meta[name="theme-color"]')?.remove()
  delete document.documentElement.dataset.theme
  document.documentElement.style.colorScheme = ''
})

it('keeps browser chrome and native controls in sync through both theme switches', () => {
  const meta = document.createElement('meta')
  meta.name = 'theme-color'
  document.head.append(meta)
  applyTheme('dark')
  expect(document.documentElement.dataset.theme).toBe('dark')
  expect(document.documentElement.style.colorScheme).toBe('dark')
  expect(meta.content).toBe(DARK_THEME_COLOR)
  applyTheme('light')
  expect(document.documentElement.dataset.theme).toBe('light')
  expect(document.documentElement.style.colorScheme).toBe('light')
  expect(meta.content).toBe(LIGHT_THEME_COLOR)
})
