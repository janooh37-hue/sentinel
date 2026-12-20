import { useLayoutEffect, useRef, useState, type ClipboardEvent, type RefObject } from 'react'
import { Bold, Italic, List, ListOrdered, Quote, Underline } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { hasPostComposeText } from './PostComposeDraft'

const FORMATS = [
  { command: 'bold', label: 'bold', Icon: Bold },
  { command: 'italic', label: 'italic', Icon: Italic },
  { command: 'underline', label: 'underline', Icon: Underline },
  { command: 'insertUnorderedList', label: 'bulletedList', Icon: List },
  { command: 'insertOrderedList', label: 'numberedList', Icon: ListOrdered },
  { command: 'formatBlock', label: 'blockquote', Icon: Quote },
] as const

type Format = (typeof FORMATS)[number]['command']

interface Props {
  id: string
  editorRef: RefObject<HTMLDivElement | null>
  initialHtml: string
  disabled: boolean
  errorId?: string
  onChange: (html: string) => void
}

export function PostComposeEditor({
  id,
  editorRef,
  initialHtml,
  disabled,
  errorId,
  onChange,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.post.compose' })
  const [seed] = useState(initialHtml)
  const range = useRef<Range | null>(null)
  const [formats, setFormats] = useState(0)

  useLayoutEffect(() => {
    // The editor owns its DOM after mount so typing, selection and undo are
    // never disturbed by draft saves or by the surrounding form rerendering.
    if (editorRef.current) editorRef.current.innerHTML = seed
  }, [editorRef, seed])

  function rememberSelection(): void {
    const selection = document.getSelection()
    if (!selection?.rangeCount || !editorRef.current?.contains(selection.getRangeAt(0).commonAncestorContainer))
      return
    range.current = selection.getRangeAt(0).cloneRange()
    setFormats(
      FORMATS.reduce((mask, { command }, index) => {
        const active =
          command === 'formatBlock'
            ? document.queryCommandValue(command).toLowerCase() === 'blockquote'
            : document.queryCommandState(command)
        return active ? mask | (1 << index) : mask
      }, 0),
    )
  }

  function publish(): void {
    const editor = editorRef.current
    if (editor) onChange(hasPostComposeText(editor.textContent ?? '') ? editor.innerHTML : '')
  }

  function format(command: Format): void {
    const editor = editorRef.current
    const selection = document.getSelection()
    if (!editor || !selection) return
    editor.focus({ preventScroll: true })
    if (range.current && editor.contains(range.current.commonAncestorContainer)) {
      selection.removeAllRanges()
      selection.addRange(range.current)
    } else if (!editor.contains(selection.anchorNode)) {
      selection.selectAllChildren(editor)
      selection.collapseToEnd()
    }
    // The browser editing command keeps the native undo stack. Prefer
    // semantic elements rather than styled spans when toggling formatting.
    document.execCommand('styleWithCSS', false, 'false')
    if (command === 'formatBlock') {
      const block = document.queryCommandValue(command).toLowerCase() === 'blockquote' ? 'div' : 'blockquote'
      document.execCommand(command, false, block)
    } else {
      document.execCommand(command)
    }
    rememberSelection()
    publish()
  }

  function paste(event: ClipboardEvent<HTMLDivElement>): void {
    event.preventDefault()
    if (disabled) return
    const text = event.clipboardData.getData('text/plain')
    if (!text) return
    // Treat paste as text; formatting is applied through the toolbar, not
    // by importing external styles, resources, or hidden content.
    if (!document.execCommand('insertText', false, text)) {
      const selection = document.getSelection()
      if (!selection?.rangeCount) return
      const insertion = selection.getRangeAt(0)
      if (!event.currentTarget.contains(insertion.commonAncestorContainer)) return
      insertion.deleteContents()
      const node = document.createTextNode(text)
      insertion.insertNode(node)
      selection.collapse(node, node.length)
    }
    publish()
  }

  return (
    <div>
      <div id={`${id}-label`} className="mb-2 text-sm font-medium">
        {t('message')}
      </div>
      <div
        className={cn('overflow-hidden rounded-md border border-border bg-surface', errorId && 'border-destructive')}
      >
        <div
          role="group"
          aria-label={t('formatting')}
          className="flex flex-wrap border-b border-border bg-surface-raised px-1 py-0.5"
        >
          {FORMATS.map(({ command, label, Icon }, index) => (
            <Button
              key={command}
              type="button"
              size="icon-sm"
              className="m-0.5 aria-pressed:bg-surface-tinted aria-pressed:text-foreground"
              variant="ghost"
              disabled={disabled}
              aria-label={t(label)}
              title={t(label)}
              aria-pressed={(formats & (1 << index)) !== 0}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => format(command)}
            >
              <Icon className="size-4" aria-hidden />
            </Button>
          ))}
        </div>
        <div
          ref={editorRef}
          id={id}
          role="textbox"
          aria-multiline="true"
          aria-labelledby={`${id}-label`}
          aria-describedby={errorId}
          aria-invalid={errorId ? true : undefined}
          aria-readonly={disabled}
          contentEditable={!disabled}
          suppressContentEditableWarning
          dir={initialHtml ? 'auto' : i18n.dir()}
          data-placeholder={t('messagePlaceholder')}
          className="min-h-44 whitespace-pre-wrap px-3 py-3 text-start text-base leading-relaxed wrap-anywhere focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring empty:before:pointer-events-none empty:before:text-muted-foreground empty:before:content-[attr(data-placeholder)] [&_blockquote]:border-s-2 [&_blockquote]:border-border [&_blockquote]:ps-3 [&_ol]:list-decimal [&_ol]:ps-6 [&_ul]:list-disc [&_ul]:ps-6"
          onInput={(event) => {
            if (!(event.nativeEvent instanceof InputEvent) || !event.nativeEvent.isComposing) publish()
          }}
          onCompositionEnd={publish}
          onSelect={rememberSelection}
          onBlur={rememberSelection}
          onPaste={paste}
          onDrop={(event) => event.preventDefault()}
        />
      </div>
    </div>
  )
}
