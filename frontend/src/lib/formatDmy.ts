/** ISO (`YYYY-MM-DD`) → `DD/MM/YYYY`, the format every GSSG paper uses. */
export function formatDmy(iso: string): string {
  const [y, m, d] = iso.split('-')
  return y && m && d ? `${d}/${m}/${y}` : iso
}

const dubaiDay = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', day: '2-digit', month: '2-digit', year: 'numeric' })

/** A UTC timestamp → the `DD/MM/YYYY` it fell on in Dubai, which is the next day after 20:00 UTC. */
export function formatInstantDmy(timestamp: string): string {
  return dubaiDay.format(new Date(timestamp))
}
