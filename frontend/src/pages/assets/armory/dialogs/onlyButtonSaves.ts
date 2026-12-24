import type { KeyboardEvent } from 'react'

/** Form `onKeyDown`: Enter in a search box or a quantity must not save. Only the button does. */
export function onlyButtonSaves(event: KeyboardEvent<HTMLFormElement>): void {
  if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault()
}
