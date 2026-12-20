export type PreviewKind = 'pdf' | 'image' | 'converted-image' | 'office' | 'slides' | 'sheet' | 'csv' | 'text' | 'structured' | 'archive'

// Mirrors Email's local-storage policy. It does not constrain what may be
// handed off to Outlook, and doesn't add extensions to internal uploads.
const formats: Readonly<Record<string, PreviewKind>> = {
  pdf: 'pdf',
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', bmp: 'image',
  heic: 'converted-image', svg: 'converted-image',
  doc: 'office', docx: 'office', odt: 'office', rtf: 'office',
  ppt: 'slides', pptx: 'slides',
  xls: 'sheet', xlsx: 'sheet', ods: 'sheet', csv: 'csv',
  txt: 'text', md: 'text', html: 'text', htm: 'text', xml: 'text', json: 'text',
  eml: 'structured', msg: 'structured', ics: 'structured', vcf: 'structured',
  zip: 'archive', '7z': 'archive', rar: 'archive', tar: 'archive', gz: 'archive', tgz: 'archive',
}

export const MAX_PREVIEW_BYTES = 25 * 1024 * 1024
export const MAX_TEXT_BYTES = 2 * 1024 * 1024

export function previewExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

export function previewKind(name: string): PreviewKind | undefined {
  const extension = previewExtension(name)
  return Object.hasOwn(formats, extension) ? formats[extension] : undefined
}

export type PreviewFailure = 'unsupported' | 'invalid' | 'limit' | 'locked' | 'unavailable' | 'changed' | 'access' | 'encoding' | 'encryption'

export class PreviewError extends Error {
  readonly reason: PreviewFailure

  constructor(reason: PreviewFailure) {
    super(reason)
    this.reason = reason
  }
}

export type TextEncoding = 'unicode' | 'windows-1256'

export function readPreviewText(bytes: Uint8Array, encoding: TextEncoding): string {
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be'
    : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8' : null
  let text: string
  try {
    text = new TextDecoder(bom ?? (encoding === 'unicode' ? 'utf-8' : encoding), { fatal: true }).decode(bytes)
  } catch {
    throw new PreviewError('encoding')
  }
  // NUL and non-whitespace ASCII controls indicate binary input. Markup, URLs
  // and formula-looking fields are displayed as text, never acted on.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(text)) throw new PreviewError('invalid')
  return text
}
