// "~습니다", "~해요", "~할까요?" 처럼 말이 끝난 모양. 뒤에 붙은 부호와 공백은 무시한다.
const SENTENCE_END = /(다|요|죠|까|네|니|자|지|함|됨|임)$/

/** 문장이 끝난 듯하면 바로, 키워드만 있거나 쓰는 중이면 손을 멈춘 뒤에 제안을 요청한다. */
export function suggestionDelay(text: string) {
  const trimmed = text.trim()
  if (!trimmed) return 350
  if (/[.?!。？！]$/.test(trimmed)) return 250
  return trimmed.includes(' ') && SENTENCE_END.test(trimmed) ? 450 : 1000
}
