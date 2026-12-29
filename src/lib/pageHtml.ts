import type { MeetingPage } from '@/types/meeting'

/** 링크로 열리는 회의록인지. `shared` 가 없는 회의록은 비공개가 생기기 전에 공개된 것이다. */
export const isPageShared = (page: MeetingPage) => page.shared !== false

// 회의록은 앱과 같은 출처에서 열리므로 본문에 무엇이 섞여도 스크립트와 외부 요청이 막히게 한다
// (공유 링크는 CloudFront 응답 헤더가 같은 일을 한다).
const CSP =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'\">"

export function securePageHtml(html: string): string {
  return /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (head) => head + CSP)
    : html.replace(/^(\s*<!doctype[^>]*>)?/i, (doctype) => doctype + CSP)
}

/** 비공개 회의록을 새 탭에서 열 주소. 두 판을 잇는 링크는 공개 주소라 임시 주소로 바꾼다. */
export function privatePageUrls(page: MeetingPage, brief: string, full?: string): string[] {
  const blobUrl = (html: string) =>
    URL.createObjectURL(new Blob([securePageHtml(html)], { type: 'text/html;charset=utf-8' }))
  if (!full || !page.fullUrl) return [blobUrl(brief)]
  // 임시 주소는 만든 뒤에야 정해져 서로를 가리킬 수 없다. 전체 내용에서는 돌아가는 링크를 뺀다.
  const fullUrl = blobUrl(full.split(`href="${page.url}"`).join(''))
  return [blobUrl(brief.split(page.fullUrl).join(fullUrl)), fullUrl]
}
