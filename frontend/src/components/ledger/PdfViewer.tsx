import PdfPreview from './PdfPreview'

/** Legacy vault/document URL adapter; attachment viewing uses binary Blobs. */
export default function PdfViewer({ base64Url }: { base64Url: string }): React.JSX.Element {
  return <div className="flex h-full min-h-0 w-full flex-col"><PdfPreview key={base64Url} base64Url={base64Url} /></div>
}
