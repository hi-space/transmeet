"""Run against a local Next server with NEXT_PUBLIC_API_ENDPOINT=<base>/__ui_api and Cognito/WS disabled."""
import asyncio
import os
from urllib.parse import parse_qs, urlparse

from playwright.async_api import async_playwright, expect


BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3100").rstrip("/")
MEETING = {"meetingId": "pilot", "title": "연장 승인", "createdAt": "2026-12-01T12:00:00Z", "messageCount": 2}
FIRST = {"id": "first", "speaker": "speaker1", "originalText": "파일럿 일정입니다.", "translatedText": "", "timestamp": "2026-12-01T12:01:00Z"}
SECOND = {**FIRST, "id": "second", "originalText": "파일럿을 2주 연장합니다.", "timestamp": "2026-12-01T12:01:02Z"}
ROW = {**MEETING, "overview": "", "topics": [{"key": "파일럿", "label": "파일럿", "messageId": "second"}],
       "matchedTopics": ["파일럿"], "score": 10,
       "evidence": [{"messageId": "second", "quote": SECOND["originalText"], "timestamp": SECOND["timestamp"]}]}


async def scenario(browser, width):
    ctx = await browser.new_context(viewport={"width": width, "height": 860}, service_workers="block")
    await ctx.add_init_script("localStorage.setItem('transmeet-settings', JSON.stringify({showConversation:false}))")
    calls = []
    page = await ctx.new_page()
    semantic_read = 0
    question = "종료 시점은 어떻게 바뀌었지?"

    async def api(route):
        nonlocal semantic_read
        request = route.request
        url = urlparse(request.url)
        path = url.path.removeprefix("/__ui_api")
        params = parse_qs(url.query)
        calls.append((request.method, path, params))
        if path == "/archive":
            earlier = {**ROW, "meetingId": "earlier", "title": "파일럿 검토",
                       "topics": [{"key": "파일럿", "label": "파일럿"}], "evidence": []}
            if "stamps" in params:
                data = {"stamps": {"pilot": "v1", "earlier": "v1"}}
            elif "ids" in params:
                rows = {"pilot": ROW, "earlier": earlier}
                data = {"entries": {i: {"stamp": "v1", "doc": {**rows[i], "remainingVocabulary": "", "vocabularyTruncated": False}}
                                    for i in params["ids"][0].split(",")}}
            elif params.get("q") == [question]:
                semantic_read += 1
                data = ({"results": [], "topics": [], "semanticStatus": "indexing"} if semantic_read == 1
                        else {"results": [{**ROW, "semanticSimilarity": 0.48}], "topics": [], "semanticStatus": "ready"})
            elif "cursor" not in params:
                data = {"results": [], "topics": [], "nextCursor": "older"}
            else:
                data = {"results": [ROW], "topics": [{"key": "파일럿", "label": "파일럿", "count": 1}]}
        elif path == "/meetings":
            assert request.method == "GET", "Opening evidence created a meeting"
            data = [MEETING]
        elif path == "/meetings/pilot/messages":
            await asyncio.sleep(0.15)
            data = {"messages": [FIRST, SECOND]}
        elif path == "/meetings/pilot":
            data = MEETING
        else:
            data = {}
        await route.fulfill(json=data)

    await ctx.route("**/__ui_api/**", api)
    try:
        await page.goto(BASE + "/archive/")
        await expect(page.get_by_role("heading", name="회의 보관함")).to_be_visible()
        await expect(page.get_by_role("heading", name="파일럿 검토")).to_be_visible()
        assert sum(path == "/archive" for _, path, _ in calls) == 2, "First visit: one stamp check, one download"
        archive_calls = sum(path == "/archive" for _, path, _ in calls)
        await page.get_by_role("link", name="관계 그래프", exact=True).click()
        graph = page.get_by_role("region", name="회의 관계 그래프")
        await expect(graph.get_by_role("button", name="회의 탐색 · 파일럿 검토")).to_be_visible()
        await graph.get_by_role("button", name="회의 탐색 · 연장 승인").click()
        await expect(graph.get_by_role("link", name="파일럿 · 근거 발언 열기")).to_have_attribute("href", "/?meeting=pilot&from=archive&message=second")
        await graph.get_by_role("button", name="이전 기준점").click()
        await expect(graph.get_by_role("heading", name="파일럿")).to_be_visible()
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await page.get_by_role("link", name="목록", exact=True).click()
        assert sum(path == "/archive" for _, path, _ in calls) == archive_calls
        await page.get_by_role("searchbox").fill("파일럿 연장")
        await page.get_by_role("button", name="검색", exact=True).click()
        topic = page.get_by_role("navigation", name="주제별 회의").get_by_role("link", name="파일럿")
        await topic.click()
        await expect(topic).to_have_attribute("aria-current", "true")
        await expect(page.get_by_role("heading", name=MEETING["title"])).to_be_visible()
        searched = [p for _, path, p in calls if path == "/archive" and p.get("q") == ["파일럿 연장"]]
        assert len(searched) == 2, "A topic filter must reuse the search it narrows"
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await page.get_by_role("searchbox").fill(question)
        await page.get_by_role("button", name="검색", exact=True).click()
        await expect(page.get_by_text("일부 회의의 의미 검색을 준비하고 있습니다.")).to_be_visible()
        await expect(page.get_by_text("질문과 의미가 가까운 발언")).to_be_visible(timeout=12000)
        await expect(page.get_by_role("link", name="근거 발언 열기", exact=False)).to_be_visible()
        before = len(calls)
        await page.goto(BASE + "/archive/?relatedTo=earlier")
        await expect(page.get_by_text("기준 회의 · 파일럿 검토")).to_be_visible()
        await expect(page.get_by_text("함께 다룬 주제 · 파일럿")).to_be_visible()
        await page.wait_for_timeout(500)
        revisit = [p for _, path, p in calls[before:] if path == "/archive"]
        assert revisit == [{"stamps": ["1"]}], f"A return visit must only check for changes: {revisit}"
        await page.get_by_role("link", name="근거 발언 열기", exact=False).click()
        card = page.locator('[data-message-id="first"].message-highlight')
        await expect(card).to_contain_text(SECOND["originalText"], timeout=20000)
        assert not any(method in ("POST", "DELETE") and path == "/meetings" for method, path, _ in calls)
        assert await page.evaluate("JSON.parse(localStorage.getItem('transmeet-settings')).showConversation") is False
        print(f"OK {width}px: paged search, semantic refresh and citation, topic filter, merged utterance")
    finally:
        await ctx.close()


async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        try:
            for width in (1280, 390):
                await scenario(browser, width)
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
