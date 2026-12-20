import { canViewDutyCover } from './dutyCover'
import { canViewFridayDuty } from './fridayDutyAccess'

export const DOCUMENT_SERVICE_CAPS = ['documents.generate', 'books.view'] as const

export function canUseDocumentServices(has: (capability: string) => boolean): boolean {
  return DOCUMENT_SERVICE_CAPS.every(has)
}

/** The catalog can also open for a standalone service with its own capability. */
export function canOpenServiceCatalog(has: (capability: string) => boolean): boolean {
  return canUseDocumentServices(has) || canViewFridayDuty(has) || canViewDutyCover(has)
}
