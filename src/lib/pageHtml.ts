// 페이지 URL 의 호스트(transmeet.hi-yoo.com)가 앱을 연 호스트와 다르면 — CloudFront 기본 도메인이나
// localhost — 교차 오리진이라 fetch 가 CORS 로 막힌다. 같은 배포가 /p/* 도 서빙하므로 현재 오리진의
// 같은 경로를 먼저 시도하고, 그래도 안 되면 원래 URL 을 시도한다.
function pageFetchUrls(url: string): string[] {
  try {
    const u = new URL(url)
    const same = `${window.location.origin}${u.pathname}${u.search}`
    return same === url ? [url] : [same, url]
  } catch {
    return [url]
  }
}

export async function fetchPageHtml(url: string, signal: AbortSignal): Promise<string> {
  let lastErr: unknown
  for (const candidate of pageFetchUrls(url)) {
    try {
      const res = await fetch(candidate, { cache: 'no-store', signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.text()
    } catch (err) {
      if (signal.aborted) throw err
      lastErr = err
    }
  }
  throw lastErr
}
