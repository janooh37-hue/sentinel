import { useMutation } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { FileUploadZone } from '@/components/ui/file-upload-zone'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { api, apiErrorMessage } from '@/lib/api'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { toast } from '@/lib/toast'

/** Step 1: an Excel file, or cells pasted from one. The file comes first: it carries real dates. */
export function BulkListInput({ text, onText, busy, error, onRead }: {
  /** Pasted text, held by the page so that leaving asks first. */
  text: string
  onText: (text: string) => void
  busy: boolean
  error: string | null
  onRead: (source: string | File) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const template = useMutation({
    mutationFn: api.downloadEmployeeListTemplate,
    onSuccess: (blob) => saveOrShareBlob(blob, 'employee-list-template.xlsx'),
    onError: (err) => { toast.error(apiErrorMessage(err)) },
  })
  return (
    <div className="space-y-4">
      {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive-text">{error}</p>}
      <div className="grid overflow-hidden rounded-lg border border-border bg-surface lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section aria-labelledby="bulk-file-heading" className="flex min-w-0 flex-col gap-4 p-5">
          <h2 id="bulk-file-heading" className="text-base font-bold">{t('employees.bulk.fileTitle')}</h2>
          <ol className="flex flex-col gap-4 text-sm">
            <li className="flex flex-col gap-2">
              <span>{t('employees.bulk.fileFill')}</span>
              <Button type="button" variant="secondary" className="min-h-11 self-start" disabled={template.isPending} onClick={() => template.mutate()}>
                <Download className="size-4" aria-hidden />{t('employees.bulk.template')}
              </Button>
            </li>
            <li className="flex flex-col gap-2">
              <span>{t('employees.bulk.fileUpload')}</span>
              <FileUploadZone
                accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                label={t('employees.bulk.chooseFile')}
                busy={busy}
                busyLabel={t('employees.bulk.checking')}
                onFile={onRead}
              />
            </li>
          </ol>
          <p className="text-sm text-muted-foreground">{t('employees.bulk.fileHint')}</p>
        </section>
        <form
          className="flex min-w-0 flex-col gap-3 border-t border-border p-5 lg:border-s lg:border-t-0"
          onSubmit={(event) => {
            event.preventDefault()
            onRead(text)
          }}
        >
          <Label htmlFor="bulk-text" className="text-base font-bold normal-case tracking-normal text-foreground">{t('employees.bulk.pasteTitle')}</Label>
          <p id="bulk-text-hint" className="text-sm text-muted-foreground">{t('employees.bulk.pasteHint')}</p>
          <Textarea
            id="bulk-text"
            aria-describedby="bulk-text-hint"
            rows={9}
            wrap="off"
            spellCheck={false}
            value={text}
            disabled={busy}
            onChange={(event) => onText(event.target.value)}
            className="font-mono text-sm"
          />
          <Button type="submit" variant="secondary" className="min-h-11 self-start" disabled={busy || !text.trim()}>
            {busy ? t('employees.bulk.checking') : t('employees.bulk.check')}
          </Button>
        </form>
      </div>
    </div>
  )
}
