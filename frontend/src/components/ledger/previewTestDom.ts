/** jsdom implements the dialog element but not the top-layer methods. The
 * browser rehearsal separately verifies native modal focus and layout. */
export function installDialogTestDom(): () => void {
  const additions = {
    show(this: HTMLDialogElement) { this.open = true },
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }
  const prototype = HTMLDialogElement.prototype
  const installed: string[] = []
  for (const [name, method] of Object.entries(additions)) {
    if (Object.hasOwn(prototype, name)) continue
    Object.defineProperty(prototype, name, { value: method, configurable: true })
    installed.push(name)
  }
  return () => { for (const name of installed) Reflect.deleteProperty(prototype, name) }
}
