import { useId, useState, type KeyboardEvent, type MouseEvent } from 'react'

/** Keep focus on the input. Use the rendered order so grouped options and
 * capability-gated creation actions have exactly the same keyboard path. */
export function usePickerList() {
  const listboxId = useId()
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState<string>()
  const [query, updateQuery] = useState('')

  function setQuery(value: string) {
    setActive(undefined)
    updateQuery(value)
  }

  function close() {
    setOpen(false)
    setQuery('')
  }

  function option(key: string) {
    const id = `${listboxId}-${encodeURIComponent(key)}`
    return {
      id,
      tabIndex: -1,
      'data-active': active === id,
      onMouseDown: (event: MouseEvent) => event.preventDefault(),
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key === 'Enter' && open) {
      event.preventDefault()
      const list = document.getElementById(listboxId)
      const selected = active ? document.getElementById(active) : list?.querySelector<HTMLElement>('[data-custom]')
      if (selected && list?.contains(selected)) selected.click()
      return
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    if (!open) {
      setOpen(true)
      return
    }
    const options = document.getElementById(listboxId)?.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled)')
    if (!options?.length) return
    const index = Array.from(options).findIndex((node) => node.id === active)
    const next = event.key === 'ArrowDown' ? (index + 1) % options.length : index <= 0 ? options.length - 1 : index - 1
    setActive(options[next].id)
    options[next].scrollIntoView?.({ block: 'nearest' })
  }

  return {
    open, query, listboxId, option, close, setQuery,
    input: {
      'aria-activedescendant': open ? active : undefined,
      onKeyDown,
      onBlur: close,
      onFocus: () => setOpen(true),
      onClick: () => setOpen(true),
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
        setQuery(event.target.value)
        setOpen(true)
      },
    },
  }
}
