// Short, labelled example questions, not answers or user data. Compare in both
// languages; the caller always presents the approved answer in the UI language.
const examples = {
  records: ['find a letter', 'look up a reference number', 'missing document', 'search records', 'وين الكتاب', 'البحث برقم المرجع', 'ابحث عن معاملة', 'مستند مفقود'],
  send: ['send a letter', 'send a directed letter', 'forward a document', 'share a record with a colleague', 'ارسل كتاب', 'ارسل كتاب الى زميل', 'ارسل كتابا موجها', 'ارسال كتاب موجه', 'تحويل المعاملة لزميل', 'ارسال مستند', 'مشاركة معاملة'],
  lock: ['auto lock', 'screen locks too soon', 'idle timer', 'change lock timeout', 'قفل الشاشة', 'الشاشة تقفل بسرعة', 'وقت القفل', 'مدة الخمول'],
  alerts: ['enable notifications', 'turn on notifications', 'enable push alerts', 'not getting alerts', 'تفعيل الاشعارات', 'افعل الاشعارات', 'تفعيل التنبيهات', 'ما توصلني تنبيهات'],
  images: ['attach a screenshot', 'include a photo', 'add pictures', 'upload an image', 'ارفق صورة', 'اضيف صورة', 'اضافة صور', 'رفع لقطة شاشة', 'سكرين شوت', 'اضيف سكرين شوت'],
  reply: ['track my ticket', 'check feedback status', 'read a response', 'see replies', 'find my feedback', 'متابعة الطلب', 'حالة البلاغ', 'وين الرد', 'الرد على سؤالي', 'الردود', 'ملاحظاتي'],
  page: ['page not available', 'link does not open', 'page not found', 'page is missing from my menu', 'الصفحة لا تفتح', 'ما تفتح الصفحة', 'صفحة غير متاحة'],
  work: ['need a page for my work', 'get more permissions', 'change my permissions', 'احتاج صفحة لعملي', 'تغيير صلاحياتي', 'زيادة صلاحيات'],
  load: ['page is not loading', 'system is slow', 'no connection', 'cannot connect', 'الصفحة لا تحمل', 'النظام بطيء', 'لا يوجد اتصال', 'انقطع الاتصال'],
  unsaved: ['lost my work', 'form was not saved', 'recover my draft', 'ضاع عملي', 'لم يتم حفظ النموذج', 'استرجاع المسودة'],
  reopen: ['reopen ticket', 'still broken', 'problem not fixed', 'issue unresolved', 'اعادة فتح البلاغ', 'المشكلة مستمرة', 'ما انحلت المشكلة', 'لم تحل'],
}

export type Topic = keyof typeof examples

export function normalizeFaq(text: string): string {
  return text.toLowerCase()
    .replace(/ـ|\p{M}/gu, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
}

const filler = new Set('how can could would should i a an the is to it my do you where please with on in me what when why and كيف ممكن يمكن يمكنني استطيع اقدر وين اين هل ابغي اريد عن من في الي علي'.split(' '))

export function faqWords(text: string): string[] {
  const terms = normalizeFaq(text).match(/[\p{L}\p{N}]+/gu) ?? []
  return terms.map((term) => term.replace(/^(?:[وفبك]?ال|لل)(?=\p{Script=Arabic}{2})/u, ''))
}

function vector(text: string): Set<string> {
  return new Set(faqWords(text).filter((term) => !filler.has(term)))
}

const training = new Map<Topic, Set<string>[]>()

// Nearest neighbour on binary term vectors. Abstain on weak or ambiguous
// questions instead of guessing. Never score outside the visible catalogue.
export function suggestAnswers<T extends { topic?: Topic; question: string; alternate?: string }>(query: string, entries: readonly T[]): T[] {
  const input = vector(query)
  const exact: T[] = []
  if (!input.size) return exact
  let best: T | undefined
  let first = 0
  let second = 0
  for (const entry of entries) {
    let samples: Set<string>[]
    if (entry.topic) {
      const cached = training.get(entry.topic)
      samples = cached ?? examples[entry.topic].map(vector)
      if (!cached) training.set(entry.topic, samples)
    } else {
      // Only use the visible, published question — never learn from a private
      // submission or keep unpublished answers in the training cache.
      samples = [vector(entry.question)]
      if (entry.alternate) samples.push(vector(entry.alternate))
    }
    let score = 0
    for (const sample of samples) {
      let shared = 0
      for (const term of sample) if (input.has(term)) shared++
      // An extra term may change the subject (leave status vs feedback
      // status) or reverse the intent. A partial overlap is not an answer.
      if (shared === input.size) score = Math.max(score, Math.sqrt(shared / sample.size))
    }
    if (score === 1) exact.push(entry)
    if (score > first) {
      best = entry
      second = first
      first = score
    } else second = Math.max(second, score)
  }
  // A more specific question must not suppress an exact match. Use the
  // ambiguity margin only when all matches are approximate.
  if (exact.length) return exact
  return best && first >= 0.6 && first - second >= 0.22 ? [best] : []
}
