import type { ArmoryAssignmentLineRead, ArmoryAssignmentSummary, ArmoryReturnLineInput, ArmoryShortfallInput } from '@/lib/api'

type Condition = NonNullable<ArmoryReturnLineInput['condition']>
export const shortfallReasons: readonly ArmoryShortfallInput['reason'][] = ['training', 'incident', 'lost', 'other']

export interface LineEvidence {
  checked: boolean
  condition: Condition
  fault: string
  rounds: string
  badCount: boolean
  reason: ArmoryShortfallInput['reason'] | ''
  reference: string
  note: string
}
export const emptyEvidence: LineEvidence = { checked: false, condition: 'ok', fault: '', rounds: '', badCount: false, reason: '', reference: '', note: '' }

interface StagedLine {
  assignmentId: number
  line: ArmoryAssignmentLineRead
  evidence: LineEvidence
  /** The line changed after the operator entered this evidence; it must be confirmed again. */
  review: boolean
}
export type StagedLines = ReadonlyMap<number, StagedLine>

export interface LineDraft {
  evidence: LineEvidence
  review: boolean
}
const noDraft: LineDraft = { evidence: emptyEvidence, review: false }

function sameLine(draft: StagedLine, assignmentId: number, line: ArmoryAssignmentLineRead) {
  const before = draft.line
  return draft.assignmentId === assignmentId && before.item.id === line.item.id && before.item.kind === line.item.kind &&
    before.serial_id === line.serial_id && before.serial_code === line.serial_code && before.batch?.id === line.batch?.id &&
    before.remaining_qty === line.remaining_qty
}

/** Entered evidence for a line, and whether it waits for reconfirmation against the current snapshot. */
export function draftFor(staged: StagedLines, assignmentId: number, line: ArmoryAssignmentLineRead): LineDraft {
  const draft = staged.get(line.id)
  if (!draft || draft.assignmentId !== assignmentId) return noDraft
  return { evidence: draft.evidence, review: draft.review || !sameLine(draft, assignmentId, line) }
}

/**
 * Ticking a kit line or entering a round count confirms the line against the shown snapshot.
 * Other edits keep a line in review.
 */
export function stageLine(
  staged: StagedLines, assignmentId: number, line: ArmoryAssignmentLineRead, patch: Partial<LineEvidence>,
  confirm = patch.checked === true || patch.rounds !== undefined,
): StagedLines {
  const next = new Map(staged)
  const draft = draftFor(staged, assignmentId, line)
  const evidence = { ...draft.evidence, ...patch }
  // A cleared count keeps the line while it holds shortfall evidence, so retyping the count loses nothing.
  const hasEntry = line.item.kind === 'ammunition' ? evidence.rounds !== '' || evidence.badCount || holdsShortfall(evidence) : evidence.checked
  if (hasEntry) next.set(line.id, { assignmentId, line, evidence, review: draft.review && !confirm })
  else next.delete(line.id)
  return next
}

/** The operator chose a shortfall reason or entered a reference. A note shows only under a reason, so the reason covers it. */
export function holdsShortfall(evidence: LineEvidence): boolean {
  return evidence.reason !== '' || evidence.reference !== ''
}

/** A changed outstanding line loses its confirmation, never its entered evidence. */
export function retainMatchingLines(staged: StagedLines, records: readonly ArmoryAssignmentSummary[]): StagedLines {
  const next = new Map<number, StagedLine>()
  let changed = false
  for (const { id, lines } of records) {
    for (const line of lines) {
      const draft = staged.get(line.id)
      if (!draft || draft.assignmentId !== id || line.remaining_qty <= 0) continue
      if (sameLine(draft, id, line)) next.set(line.id, draft)
      else {
        next.set(line.id, { assignmentId: id, line, evidence: { ...draft.evidence, checked: false }, review: true })
        changed = true
      }
    }
  }
  return changed || next.size !== staged.size ? next : staged
}

export function roundsCount(evidence: LineEvidence, remaining: number): number | null {
  if (evidence.badCount || !/^\d+$/.test(evidence.rounds)) return null
  const qty = Number(evidence.rounds)
  return Number.isSafeInteger(qty) && qty <= remaining ? qty : null
}

function validReference(value: string) {
  const length = [...value].length
  return length >= 3 && length <= 80 && /[\p{L}\p{Nd}][\s\S]*[\p{L}\p{Nd}]/u.test(value)
}

export function planReturn(record: ArmoryAssignmentSummary, staged: StagedLines) {
  const lines: ArmoryReturnLineInput[] = []
  let hasShortfall = false
  let error: 'needLineReview' | 'countRoundsPrecisely' | 'needFault' | 'needShortfall' | 'needReasonDetail' | null = null
  for (const line of record.lines) {
    if (line.remaining_qty <= 0) continue
    const { evidence, review } = draftFor(staged, record.id, line)
    if (review) { error ??= 'needLineReview'; continue }
    const ids = { assignment_line_id: line.id, expected_remaining_qty: line.remaining_qty }
    if (line.item.kind === 'ammunition') {
      // Shortfall evidence without a count is unfinished: the record waits for the count.
      if (!evidence.rounds && !evidence.badCount) { if (holdsShortfall(evidence)) error ??= 'countRoundsPrecisely'; continue }
      const qty = roundsCount(evidence, line.remaining_qty)
      if (qty === null) { error ??= 'countRoundsPrecisely'; continue }
      let shortfall: ArmoryShortfallInput | null = null
      if (qty < line.remaining_qty) {
        hasShortfall = true
        const reference = evidence.reference.trim()
        const note = evidence.note.trim()
        if (!evidence.reason || !validReference(reference)) { error ??= 'needShortfall'; continue }
        if (evidence.reason === 'other' && [...note].length < 3) { error ??= 'needReasonDetail'; continue }
        shortfall = { reason: evidence.reason, reference, note: evidence.reason === 'other' ? note : null }
      }
      lines.push({ ...ids, returned_qty: qty, condition: null, shortfall })
    } else if (evidence.checked) {
      const condition = line.serial_id === null ? null : evidence.condition
      const fault = evidence.fault.trim()
      if (condition === 'repair' && [...fault].length < 3) { error ??= 'needFault'; continue }
      lines.push({ ...ids, returned_qty: line.remaining_qty, condition, shortfall: null, ...(condition === 'repair' ? { fault_note: fault } : {}) })
    }
  }
  return { record, lines, hasShortfall, error }
}
