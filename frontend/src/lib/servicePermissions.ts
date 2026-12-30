import { canViewDutyCover } from './dutyCover'
import { canViewFridayDuty } from './fridayDutyAccess'
import { canOpenPapers } from './paperAccess'

export function canUseDocumentServices(has: (capability: string) => boolean): boolean {
  return has('documents.generate') && canOpenPapers(has)
}

/** The catalog can also open for a standalone service with its own capability. */
export function canOpenServiceCatalog(has: (capability: string) => boolean): boolean {
  return canUseDocumentServices(has) || canViewFridayDuty(has) || canViewDutyCover(has)
}
