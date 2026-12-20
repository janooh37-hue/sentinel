import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'

import { DialogContent, DialogDescription, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import type { PostPreviewFile } from './postFlowApi'

const UnifiedPreview = lazy(() =>
  import('@/components/ledger/UnifiedPreview').then((module) => ({ default: module.UnifiedPreview })),
)

export function PostFilePreview({ files, selected, onClose }: {
  files: PostPreviewFile[]
  selected: string
  onClose: () => void
}): React.JSX.Element | null {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose' })
  const start = files.findIndex(({ id }) => id === selected)
  if (start < 0) return null
  return (
    <Suspense fallback={
      <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
        <DialogContent>
          <DialogTitle><bdi>{files[start].name}</bdi></DialogTitle>
          <DialogDescription role="status">{t('filePreview.loading')}</DialogDescription>
        </DialogContent>
      </DialogRoot>
    }>
      <UnifiedPreview files={files} startIndex={start} onClose={onClose} />
    </Suspense>
  )
}
