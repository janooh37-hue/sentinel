import PdfPreview from './PdfPreview'

/** Legacy vault/document URL adapter; attachment viewing uses binary Blobs. */
export default function PdfViewer({ base64Url, embedded }: { base64Url: string; embedded?: boolean }): React.JSX.Element {
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <PdfPreview key={base64Url} base64Url={base64Url} embedded={embedded} />
    </div>
  )
}
