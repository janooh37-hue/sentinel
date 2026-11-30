/** Keep focus in Checks when a confirmed fix removes the focused line. */
export async function saveCheckFix(trigger: HTMLButtonElement, save: () => Promise<unknown>): Promise<void> {
  const checks = trigger.closest<HTMLElement>('[data-ts-checks]')
  const line = trigger.closest('[data-ts-check-line]')
  const hadFocus = line?.contains(document.activeElement)
  await save()

  if (!checks?.isConnected) return
  const focused = document.activeElement
  // A mutation may refresh the grid before its promise resolves. In that case
  // the browser has already dropped focus, unless the operator moved it away.
  if (line?.contains(focused) || (hadFocus && !trigger.isConnected && focused === document.body)) {
    checks.focus({ preventScroll: true })
  }
}
