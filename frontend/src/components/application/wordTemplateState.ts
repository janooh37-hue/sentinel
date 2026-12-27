/** Whether the chosen Word template can be sent: one rule for the picker and the submit. */

/** What a `['word-templates']` query result and its cached state both carry. */
interface TemplateList {
  data?: unknown
  status: 'pending' | 'error' | 'success'
  fetchStatus: 'fetching' | 'paused' | 'idle'
  dataUpdatedAt: number
}

/**
 * `since` is when the visit that restored the name began: such a name waits for
 * a list fetched successfully from then on. 0 means the user picked it from the
 * list on screen, and it holds while that list names it.
 */
export function wordTemplateState(
  list: TemplateList | undefined,
  name: string,
  since: number,
): 'ready' | 'loading' | 'failed' | 'gone' {
  const listed = (list?.data as { name: string }[] | undefined)?.some((template) => template.name === name)
  const checked = list?.status === 'success' && list.dataUpdatedAt >= since
  if (listed && (!since || checked)) return 'ready'
  if (list?.fetchStatus === 'fetching') return 'loading'
  return checked ? 'gone' : 'failed'
}
