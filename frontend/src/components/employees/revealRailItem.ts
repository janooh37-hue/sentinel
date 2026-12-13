/** Reveal an item along its own rail, never scroll the route or page. */
export function revealRailItem(rail: HTMLElement | null, item: Element | null | undefined): void {
  if (!rail || !item || rail.scrollWidth <= rail.clientWidth) return
  const left = rail.getBoundingClientRect().left + rail.clientLeft
  const right = left + rail.clientWidth
  const bounds = item.getBoundingClientRect()
  // Physical deltas work in both directions, including RTL's negative scrollLeft.
  if (bounds.left < left) rail.scrollLeft += bounds.left - left
  else if (bounds.right > right) rail.scrollLeft += bounds.right - right
}
