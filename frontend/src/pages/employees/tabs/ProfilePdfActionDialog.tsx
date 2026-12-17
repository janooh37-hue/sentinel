import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { api, apiErrorMessage } from '@/lib/api'

import { hasInvalidPathTokens, PROFILE_PDF_KIND, resolveFiledPdfName, stripPdfExtension } from './profilePdfNaming'

export interface PdfAction {
  kind: 'rename' | 'delete'
  filename: string
}

interface Props {
  employeeId: string
  action: PdfAction
  returnFocusRef: React.RefObject<HTMLButtonElement | null>
  onClose: (saved: boolean) => void
}

export function ProfilePdfActionDialog({ employeeId, action, returnFocusRef, onClose }: Props) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { filename } = action
  const deleting = action.kind === 'delete'
  const [name, setName] = useState(() => stripPdfExtension(filename))
  const invalid = !deleting && hasInvalidPathTokens(name)
  const nextName = resolveFiledPdfName(filename, name)
  const mutation = useMutation({
    mutationFn: () => deleting
      ? api.deleteVaultFile(employeeId, PROFILE_PDF_KIND, filename)
      : api.renameProfilePdf(employeeId, filename, nextName),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['vault', employeeId] })
      onClose(true)
    },
  })
  const blocked = mutation.isPending || invalid || (!deleting && nextName === filename)

  return (
    <DialogRoot open onOpenChange={(open) => { if (!open && !mutation.isPending) onClose(false) }}>
      <DialogContent className="max-w-md overflow-y-auto" hideClose={mutation.isPending} returnFocusRef={returnFocusRef}>
        <DialogHeader className="pe-16">
          <DialogTitle>{t(deleting ? 'employee.docs.deleteTitle' : 'employee.docs.renameTitle')}</DialogTitle>
          <DialogDescription>
            <bdi dir="auto" className="block wrap-anywhere font-medium text-foreground">{filename}</bdi>
            {deleting && t('employee.docs.deleteWarning')}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4 p-5" onSubmit={(event) => {
          event.preventDefault()
          if (!blocked) mutation.mutate()
        }}>
          {!deleting && (
            <label className="grid gap-2 text-sm font-medium">
              <span>{t('employee.docs.upload.documentName')}</span>
              <Input dir="auto" value={name} disabled={mutation.isPending} aria-invalid={invalid}
                onChange={(event) => {
                  setName(event.target.value)
                  if (mutation.isError) mutation.reset()
                }} />
            </label>
          )}
          {(invalid || mutation.isError) && (
            <p role="alert" className="wrap-anywhere text-sm text-destructive">
              {invalid ? t('employee.docs.errors.badFilename') : apiErrorMessage(mutation.error)}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="secondary" disabled={mutation.isPending} onClick={() => onClose(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant={deleting ? 'destructive' : 'default'} disabled={blocked}>
              {t(deleting ? 'common.delete' : 'common.save')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  )
}
