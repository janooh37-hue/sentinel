import { afterAll, describe, expect, it } from 'vitest'

import i18n from '@/lib/i18n'
import { FEEDBACK_STATUSES, feedbackDateLocale } from '@/lib/feedback'

import { briefTemplate } from './briefTemplate'
import { githubIssueNumber, inboxStatusText, statusLabel } from './inboxModel'

describe('inboxStatusText', () => {
  afterAll(async () => {
    await i18n.changeLanguage('en')
  })

  it.each(['en', 'ar'])('words "waiting for reply" for the owner in %s, and leaves the rest shared', async (lang) => {
    await i18n.changeLanguage(lang)
    const t = i18n.t.bind(i18n)
    expect(inboxStatusText(t, 'waiting_for_reply')).toBe(t('feedback.inbox.statusWaitingForSubmitter'))
    expect(inboxStatusText(t, 'waiting_for_reply')).not.toBe(t('feedback.status.waiting_for_reply'))
    for (const status of FEEDBACK_STATUSES.filter((s) => s !== 'waiting_for_reply')) {
      expect(inboxStatusText(t, status)).toBe(t(`feedback.status.${status}`))
    }
    expect(statusLabel(t, 'closed', 'not_planned')).toBe(
      `${t('feedback.status.closed')} · ${t('feedback.closure.not_planned')}`,
    )
  })
})

describe('feedbackDateLocale', () => {
  it('is day-first English and Western-digit Arabic on both feedback surfaces', () => {
    expect(feedbackDateLocale('en')).toBe('en-GB')
    expect(feedbackDateLocale('ar')).toBe('ar-u-nu-latn')
  })
})

it.each([
  'https://github.com/another/sentinel/issues/10',
  'https://github.com/janooh37-hue/sentinel/pull/10',
  'https://github.com/janooh37-hue/sentinel/issues/10/comments/1',
  'https://github.com/janooh37-hue/sentinel/issues/10?query=1',
  'https://github.com/janooh37-hue/sentinel/issues/10#comment',
  'https://github.com/janooh37-hue/sentinel/issues/9007199254740993',
])('rejects a brief link that is not a canonical Sentinel issue: %s', (url) => {
  expect(githubIssueNumber(url)).toBeNull()
})

it('strips free text from legacy clipboard context without losing the recognized route', () => {
  const content = briefTemplate({
    kind: 'problem',
    routePattern: '/employees/PrivateName/activity?unit=StaffUnit',
    appCommit: 'abc1234\nStaffName',
  })
  expect(content).toContain('Route pattern: /employees/:id/activity')
  expect(content).not.toMatch(/PrivateName|StaffUnit|StaffName/)
})
