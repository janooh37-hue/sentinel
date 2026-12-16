/**
 * The "Copy brief template" skeleton for an Engineering brief (ADR 0012).
 *
 * The repository is public, so the input is limited to the de-identified
 * captured context: it never receives a Feedback submission's summary,
 * description, messages or Submitter. The template is English because it is
 * written into a GitHub issue, whatever the owner's UI language.
 */
import { routePattern, type FeedbackKind } from '@/lib/feedback'
import i18n from '@/lib/i18n'

export interface BriefTemplateSource {
  kind: FeedbackKind
  routePattern: string
  appCommit: string | null
}

export function briefTemplate({ kind, routePattern: capturedRoute, appCommit }: BriefTemplateSource): string {
  const en = i18n.getFixedT('en')
  const commit = appCommit && /^[a-f0-9]{7,64}$/i.exec(appCommit)?.[0] === appCommit ? appCommit : 'unknown'
  return [
    `Kind: ${en(`feedback.kind.${kind}`)}`,
    `Route pattern: ${routePattern(capturedRoute)}`,
    `App commit: ${commit}`,
    '',
    '## Steps to reproduce',
    '',
    '1. ',
    '',
    '## Expected',
    '',
    '',
    '## Actual',
    '',
    '',
    '## Acceptance criteria',
    '',
    '- [ ] ',
    '',
  ].join('\n')
}
