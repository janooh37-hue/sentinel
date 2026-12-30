import { afterEach, describe, expect, it } from 'vitest'

import { ApiError, apiErrorMessage } from '@/lib/api'
import i18n from '@/lib/i18n'
import ar from '@/locales/ar.json'
import en from '@/locales/en.json'

describe('apiErrorMessage', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en')
  })

  it('replaces the server detail of a 403 with the localized permission message', async () => {
    const denied = new ApiError(403, 'FORBIDDEN', 'Admin access required.')
    expect(apiErrorMessage(denied)).toBe("You don't have permission for this")
    await i18n.changeLanguage('ar')
    expect(apiErrorMessage(denied)).toBe('لا تملك صلاحية لهذا الإجراء')
  })

  it('treats any 403 without a specific code as a permission refusal', () => {
    // A proxy-generated 403 carries no envelope, so its code is synthesized.
    expect(apiErrorMessage(new ApiError(403, 'HTTP_403', 'Forbidden'))).toBe("You don't have permission for this")
  })

  it.each([
    ['ACCOUNT_REJECTED', 'Your access request was declined. Contact IT.', 'رُفض طلب الوصول. تواصل مع قسم تقنية المعلومات.'],
    ['ACCOUNT_PENDING', 'Your account is awaiting admin approval.', 'حسابك في انتظار موافقة المسؤول.'],
    ['ACCOUNT_DISABLED', 'This account is disabled. Contact your administrator.', 'هذا الحساب معطّل. تواصل مع المسؤول.'],
    ['ACCOUNT_LOCKED', 'This account is locked. Contact IT to unlock it.', 'هذا الحساب مقفل. تواصل مع قسم تقنية المعلومات لإلغاء القفل.'],
    [
      'DOCX_LOCKED_AFTER_SIGNING',
      'This document is signed, so its editable Word file is locked.',
      'هذا المستند موقّع، لذا أصبح ملف Word القابل للتعديل مقفلاً.',
    ],
    ['SECRET_CLEARANCE_REQUIRED', 'Secret clearance is required for Secret records.', 'المعاملات السرية تتطلب تصريح الاطلاع على السري.'],
    ['RECORD_TYPE_FORBIDDEN', "You don't have access to this record type.", 'لا تملك صلاحية الوصول إلى هذا النوع من المعاملات.'],
    [
      'INCLUDED_PAPERS_CREATOR_ONLY',
      'Only the person who created this record can manage its included papers.',
      'لا يدير الأوراق المضمّنة في هذه المعاملة إلا من أنشأها.',
    ],
    ['WORD_SESSION_NOT_OWNER', 'This Word session belongs to another user.', 'جلسة Word هذه تابعة لمستخدم آخر.'],
    [
      'INMATE_REPORTER_IDENTITY_MISMATCH',
      'The signer must be the employee linked to your account.',
      'يجب أن يكون الموقّع هو الموظف المرتبط بحسابك.',
    ],
    ['APPROVED_IMPORT_TOKEN_FORBIDDEN', 'This staged import belongs to another user.', 'ملف الاستيراد المؤقت تابع لمستخدم آخر.'],
  ])('keeps the specific meaning of a %s refusal ahead of the permission fallback', async (code, en, ar) => {
    const refusal = new ApiError(403, code, 'server detail')
    expect(apiErrorMessage(refusal)).toBe(en)
    await i18n.changeLanguage('ar')
    expect(apiErrorMessage(refusal)).toBe(ar)
  })

  it.each([
    ['PERMIT_LETTER_EDITED_IN_WORD', en.permits.letterChanges.managerInWord, ar.permits.letterChanges.managerInWord],
    ['MANAGER_INACTIVE', en.errors.managerInactive, ar.errors.managerInactive],
  ])('tells the operator what to do about %s in both languages', async (code, english, arabic) => {
    const refusal = new ApiError(409, code, 'server detail')
    expect(apiErrorMessage(refusal)).toBe(english)
    await i18n.changeLanguage('ar')
    expect(apiErrorMessage(refusal)).toBe(arabic)
  })

  it.each([
    [409, 'LINE_MANAGER_REQUIRED', 'Ask an administrator to set your line manager.', 'اطلب من المسؤول تعيين مديرك المباشر.'],
    [409, 'NOT_LINE_MANAGER_STAGE', 'This record is no longer waiting for your approval as line manager. Reload to see its current stage.', 'لم تعد هذه المعاملة بانتظار اعتمادك بصفتك المدير المباشر. أعد التحميل لمعرفة مرحلتها الحالية.'],
    [422, 'BRANCH_APPROVER_NOT_ELIGIBLE', 'Choose an active branch manager other than the author and the line manager.', 'اختر مدير فرع حسابه نشط، غير كاتب المعاملة والمدير المباشر.'],
    [422, 'LINE_MANAGER_NOT_APPLICABLE', 'Only fleet reporter accounts have a line manager.', 'لا يُعيَّن المدير المباشر إلا لحسابات موظفي النقليات.'],
    [422, 'NOT_A_VEHICLE_LETTER', 'Only Fines, Accident and Odometer letters can be rebuilt.', 'لا يمكن إعادة إنشاء إلا خطابات المخالفات والحوادث وعداد المسافة.'],
    [422, 'ACCIDENT_ARABIC_REQUIRED', 'Add the Arabic location and description before issuing the letter.', 'أضف الموقع والوصف بالعربية قبل إصدار الخطاب.'],
    [422, 'LINE_MANAGER_NOT_ELIGIBLE', 'Choose another active account that can approve records.', 'اختر حسابًا نشطًا آخر يملك صلاحية اعتماد المعاملات.'],
    [403, 'SCOPED_ROLE_INPUT_FORBIDDEN', "Your role can't set this option. Your approval route and signatures are set for you.", 'لا يمكن لدورك تحديد هذا الخيار؛ يُحدَّد مسار الاعتماد والتوقيعات تلقائيًا.'],
    [409, 'SCOPED_ROLE_STATE_LOCKED', 'This paper can no longer be edited. Reload to see its current state.', 'لم يعد بالإمكان تعديل هذه المعاملة. أعد التحميل لمعرفة حالتها الحالية.'],
    [409, 'SCOPED_ROLE_EMPLOYEE_REQUIRED', 'Ask an administrator to link your employee record.', 'اطلب من المسؤول ربط حسابك بسجلك الوظيفي.'],
  ])('maps the fleet chain refusal %i %s in both languages', async (status, code, en, ar) => {
    const refusal = new ApiError(status, code, 'server detail')
    expect(apiErrorMessage(refusal)).toBe(en)
    await i18n.changeLanguage('ar')
    expect(apiErrorMessage(refusal)).toBe(ar)
  })

  it.each([
    ['AUTH_FAILED', 'authFailed'],
    ['CONNECT_FAILED', 'connectFailed'],
    ['FOLDER_UNAVAILABLE', 'folderUnavailable'],
    ['QUOTA_EXCEEDED', 'quotaExceeded'],
    ['MESSAGE_TOO_LARGE', 'messageTooLarge'],
    ['REJECTED', 'rejected'],
    ['UNCERTAIN', 'uncertain'],
    ['LOCAL_SAVE_FAILED', 'localSaveFailed'],
  ])('explains handoff %s in the active language without provider details', async (code, key) => {
    for (const lang of ['en', 'ar']) {
      await i18n.changeLanguage(lang)
      const message = apiErrorMessage(new ApiError(502, `EMAIL_HANDOFF_${code}`, 'raw provider detail'))
      expect(message).toBe(i18n.getResource(lang, 'translation', `errors.emailHandoff.${key}`))
    }
  })

  it('keeps server detail in English', () => {
    expect(apiErrorMessage(new ApiError(401, 'UNAUTHENTICATED', 'Sign in again.'))).toBe('Sign in again.')
    expect(apiErrorMessage(new ApiError(409, 'LEAVE_STATE_FORBIDDEN', 'Leave is already approved.'))).toBe(
      'Leave is already approved.',
    )
  })

  it('replaces non-Arabic server detail in Arabic but preserves Arabic detail', async () => {
    await i18n.changeLanguage('ar')
    expect(apiErrorMessage(new ApiError(409, 'RECORD_LOCKED', 'Record is locked.'))).toBe('تعذّر إكمال الطلب')
    expect(apiErrorMessage(new ApiError(409, 'RECORD_LOCKED', 'السجل مقفل'))).toBe('السجل مقفل')
  })

  it.each([
    ['en', 'Could not reach the server', 'Something went wrong'],
    ['ar', 'تعذر الاتصال بالخادم', 'حدث خطأ ما'],
  ])('localizes network and unexpected errors in %s', async (language, network, generic) => {
    await i18n.changeLanguage(language)
    expect(apiErrorMessage(new TypeError('Failed to fetch'))).toBe(network)
    expect(apiErrorMessage(new Error('boom'))).toBe(generic)
    expect(apiErrorMessage('Failed to fetch')).toBe(generic)
    expect(apiErrorMessage(null)).toBe(generic)
  })
})
