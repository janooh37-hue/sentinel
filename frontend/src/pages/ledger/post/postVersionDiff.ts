export type TextChange = { kind: 'same' | 'added' | 'removed'; text: string }

// Preserve spaces and punctuation for Arabic and English. Common end matter is
// removed before comparing so a long inserted paragraph is not also a deletion.
const TOKEN = /\s+|[\p{L}\p{M}\p{N}]+|[^\s\p{L}\p{M}\p{N}]/gu
const LOOKAHEAD = 24

export function diffPostText(before: string, after: string): TextChange[] {
  if (before === after) return before ? [{ kind: 'same', text: before }] : []
  const from = before.match(TOKEN) ?? []
  const to = after.match(TOKEN) ?? []
  const changes: TextChange[] = []
  const append = (kind: TextChange['kind'], text: string) => {
    if (!text) return
    const last = changes.at(-1)
    if (last?.kind === kind) last.text += text
    else changes.push({ kind, text })
  }

  let endFrom = from.length
  let endTo = to.length
  let left = 0
  let right = 0
  while (left < endFrom && right < endTo && from[left] === to[right]) {
    append('same', from[left++])
    right++
  }
  while (endFrom > left && endTo > right && from[endFrom - 1] === to[endTo - 1]) {
    endFrom--
    endTo--
  }
  while (left < endFrom && right < endTo) {
    if (from[left] === to[right]) {
      append('same', from[left++])
      right++
      continue
    }
    // Resynchronize on a word and its right context, not on a space that
    // happens to match. Bound the scan independently of the message length.
    let distance = LOOKAHEAD + 1
    let cutFrom = left + 1
    let cutTo = right + 1
    for (let i = left; i < endFrom && i - left < distance; i++) {
      const token = from[i]
      if (!/^[\p{L}\p{N}]/u.test(token)) continue
      for (let j = right; j < endTo && i - left + j - right < distance; j++) {
        if (token !== to[j] || from[i + 1] !== to[j + 1]) continue
        distance = i - left + j - right
        cutFrom = i
        cutTo = j
        break
      }
    }
    append('removed', from.slice(left, cutFrom).join(''))
    append('added', to.slice(right, cutTo).join(''))
    left = cutFrom
    right = cutTo
  }
  append('removed', from.slice(left, endFrom).join(''))
  append('added', to.slice(right, endTo).join(''))
  append('same', from.slice(endFrom).join(''))
  return changes
}

export function postBodyText(html: string): string {
  if (!html) return ''
  const template = document.createElement('template')
  template.innerHTML = html
  const parts: string[] = []
  const collect = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? '')
    } else if (node instanceof Element) {
      if (node.matches('script,style,template,noscript')) return
      node.childNodes.forEach(collect)
      if (node.matches('br,p,div,li,blockquote,h1,h2,h3,h4,h5,h6')) parts.push('\n')
    }
  }
  template.content.childNodes.forEach(collect)
  return parts.join('').trimEnd()
}
