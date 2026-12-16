// Short, labelled example questions, not answers or user data. Compare in both
// languages; the caller always presents the approved answer in the UI language.
const examples = {
  records: ['find a letter', 'look up a reference number', 'missing document', 'search records', 'وين الكتاب', 'البحث برقم المرجع', 'ابحث عن معاملة', 'مستند مفقود'],
  send: ['send a letter', 'forward a document', 'share a record with a colleague', 'ارسل كتاب', 'تحويل المعاملة لزميل', 'ارسال مستند', 'مشاركة معاملة'],
  lock: ['auto lock', 'screen locks too soon', 'idle timer', 'change lock timeout', 'قفل الشاشة', 'الشاشة تقفل بسرعة', 'وقت القفل', 'مدة الخمول'],
  alerts: ['notifications', 'enable push alerts', 'not getting alerts', 'اشعارات', 'تفعيل التنبيهات', 'ما توصلني تنبيهات'],
  images: ['attach a screenshot', 'include a photo', 'add pictures', 'upload an image', 'ارفق صورة', 'اضافة صور', 'رفع لقطة شاشة', 'سكرين شوت'],
  reply: ['track my ticket', 'check status', 'read a response', 'see replies', 'find my feedback', 'متابعة الطلب', 'حالة البلاغ', 'وين الرد', 'الردود', 'ملاحظاتي'],
  reopen: ['reopen ticket', 'still broken', 'problem not fixed', 'issue unresolved', 'اعادة فتح البلاغ', 'المشكلة مستمرة', 'ما انحلت المشكلة', 'لم تحل'],
}

type Topic = keyof typeof examples

export function normalizeFaq(text: string): string {
  return text.toLowerCase().replace(/ـ|\p{M}/gu, '').replace(/[أإآٱ]/g, 'ا')
}

const filler = new Set('how can could would should i a an the is to it my do you where please with on in me what when why and كيف ممكن وين اين هل ابغي اريد عن من في الي'.split(' '))

function vector(text: string): Set<string> {
  const terms = normalizeFaq(text).match(/[\p{L}\p{N}]+/gu) ?? []
  return new Set(terms.filter((term) => !filler.has(term)).map((term) => term.replace(/^ال(?=.{3})/u, '')))
}

const training = new Map<Topic, Set<string>[]>()

// Nearest neighbour on binary term vectors. Abstain on weak or ambiguous
// questions instead of guessing. Never score outside the visible catalogue.
export function suggestAnswer<T extends { topic: Topic }>(query: string, entries: readonly T[]): T | undefined {
  const input = vector(query)
  if (!input.size) return
  let best: T | undefined
  let first = 0
  let second = 0
  for (const entry of entries) {
    let samples = training.get(entry.topic)
    if (!samples) {
      samples = examples[entry.topic].map(vector)
      training.set(entry.topic, samples)
    }
    let score = 0
    for (const sample of samples) {
      let shared = 0
      for (const term of sample) if (input.has(term)) shared++
      score = Math.max(score, shared / Math.sqrt(input.size * sample.size))
    }
    if (score > first) {
      best = entry
      second = first
      first = score
    } else second = Math.max(second, score)
  }
  return first >= 0.6 && first - second >= 0.22 ? best : undefined
}
