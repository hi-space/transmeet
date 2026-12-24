"""Run against a local Next server with NEXT_PUBLIC_API_ENDPOINT=<base>/__ui_api and Cognito/WS disabled."""
import asyncio
import os
from urllib.parse import parse_qs, urlparse

from playwright.async_api import async_playwright, expect


ARTIFACTS = os.environ.get("TRANSMEET_TEST_ARTIFACTS", "/tmp/transmeet-archive")
BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3100").rstrip("/")
MEETING = {"meetingId": "pilot", "title": "[한빛전자] 연장 승인", "createdAt": "2026-12-01T12:00:00Z", "messageCount": 2}
FIRST = {"id": "first", "speaker": "speaker1", "originalText": "파일럿 일정입니다.", "translatedText": "", "timestamp": "2026-12-01T12:01:00Z"}
SECOND = {**FIRST, "id": "second", "originalText": "파일럿을 2주 연장합니다.", "timestamp": "2026-12-01T12:01:02Z"}
ROW = {**MEETING, "overview": "", "topics": [{"key": "파일럿", "label": "파일럿", "messageId": "second"}],
       "matchedTopics": ["파일럿"], "score": 10,
       "evidence": [{"messageId": "second", "quote": SECOND["originalText"], "timestamp": SECOND["timestamp"]}]}


async def scenario(browser, width):
    ctx = await browser.new_context(viewport={"width": width, "height": 860}, service_workers="block")
    await ctx.add_init_script("localStorage.setItem('transmeet-settings', JSON.stringify({showConversation:false}))")
    calls, tags, rules = [], [], []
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
            earlier = {**ROW, "meetingId": "earlier", "title": "[한빛전자] 파일럿 검토", "createdAt": "2026-11-20T12:00:00Z",
                       "topics": [{"key": "파일럿", "label": "파일럿"}], "evidence": []}
            if "stamps" in params:
                data = {"stamps": {"pilot": f"v{len(tags)}", "earlier": "v0"}}
            elif "ids" in params:
                edited = {"topics": ["고객", "파일럿"], **(tags[-1] if tags else {})}
                rows = {
                    "pilot": {**ROW, **({"tags": tags[-1]} if tags else {}),
                              "topics": [ROW["topics"][0] if t == "파일럿" else {"key": t, "label": t} for t in edited["topics"]],
                              "digest": {"topics": [{"name": "파일럿 기간", "point": "현장 적용이 늦어 기간이 모자란다는 의견"}],
                                         "decisions": ["파일럿을 2주 연장하기로 함"]}},
                    "earlier": {**earlier, "topics": [{"key": "내부", "label": "내부"}, *earlier["topics"]],
                                "digest": {"topics": [], "decisions": ["검토 기준을 정함"]}},
                }
                data = {"entries": {i: {"stamp": f"v{len(tags)}" if i == "pilot" else "v0", "doc": {**rows[i], "remainingVocabulary": "", "vocabularyTruncated": False}}
                                    for i in params["ids"][0].split(",")}}
            elif params.get("q") == [question]:
                semantic_read += 1
                data = ({"results": [], "topics": [], "semanticStatus": "indexing"} if semantic_read == 1
                        else {"results": [{**ROW, "semanticSimilarity": 0.48}], "topics": [], "semanticStatus": "ready"})
            elif "cursor" not in params:
                data = {"results": [], "topics": [], "nextCursor": "older"}
            else:
                data = {"results": [ROW], "topics": [{"key": "파일럿", "label": "파일럿", "count": 1}]}
        elif path == "/archive/tags":
            body = request.post_data_json if request.method != "GET" else None
            if request.method == "GET":
                data = {"rules": {"현장시험": {"from": "현장 시험", "to": "파일럿"}, "잡담": {"from": "잡담", "to": ""}}}
            elif request.method == "PUT":
                rules.append(body["changes"])
                data = {"saved": len(body["changes"])}
            else:
                assert {"name": "파일럿", "count": 2} in body["tags"] and body["groups"] == ["한빛전자"], body
                assert not any(t["name"] in ("고객", "내부", "행사") for t in body["tags"]), body
                data = {"merge": [{"to": "현장 적용", "from": ["파일럿"]}], "drop": ["예산"]}
        elif path == "/meetings/pilot/tags":
            await asyncio.sleep(0.1)
            tags.append(request.post_data_json["tags"])
            data = {"tags": tags[-1]}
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
        await expect(page.get_by_role("heading", name="그룹별 회의")).to_be_visible()
        await expect(page.get_by_role("region", name="검색 결과").get_by_role("link", name="한빛전자")).to_be_visible()
        assert sum(path == "/archive" for _, path, _ in calls) == 2, "First visit: one stamp check, one download"
        archive_calls = sum(path == "/archive" for _, path, _ in calls)
        # Customers come first. One customer reads as a history of topics and decisions.
        results = page.get_by_role("region", name="검색 결과")
        await expect(page.get_by_role("heading", name="그룹별 회의")).to_be_visible()
        await page.screenshot(path=f"{ARTIFACTS}/customers-{width}.png")
        await results.get_by_role("link", name="한빛전자").click()
        await expect(results.get_by_text("파일럿을 2주 연장하기로 함")).to_be_visible()
        await expect(results.get_by_text("검토 기준을 정함")).to_be_visible()
        await page.screenshot(path=f"{ARTIFACTS}/history-{width}.png")
        await page.get_by_role("button", name="더 보기", exact=False).click()
        await page.get_by_role("navigation", name="태그별 회의").get_by_role("link", name="내부").click()
        await expect(results.get_by_text("검토 기준을 정함")).to_be_visible()
        await expect(results.get_by_text("파일럿을 2주 연장하기로 함")).to_have_count(0)
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await page.get_by_role("link", name="전체 보기").click()
        await page.get_by_role("link", name="전체 회의", exact=True).click()
        await expect(page.get_by_role("heading", name="연장 승인")).to_be_visible()
        assert sum(path == "/archive" for _, path, _ in calls) == archive_calls, "Browsing needs no request"
        # Quick edits build on each other, then the list shows what was saved.
        row = page.get_by_role("listitem").filter(has=page.get_by_role("heading", name="연장 승인"))
        await row.get_by_role("button", name="태그 편집").click()
        editor = page.get_by_role("dialog", name="태그 편집")
        bounds = await editor.bounding_box()
        assert bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= width, bounds
        for tag in ("행사", "예산"):
            await editor.get_by_label("태그 추가").fill(tag)
            await editor.get_by_label("태그 추가").press("Enter")
        await editor.get_by_role("button", name="고객 태그 빼기").click()
        await page.screenshot(path=f"{ARTIFACTS}/edit-{width}.png")
        await expect(row.get_by_role("link", name="예산", exact=True)).to_be_visible()
        await expect(row.get_by_role("link", name="행사", exact=True)).to_be_visible()
        await expect(row.get_by_role("link", name="고객", exact=True)).to_have_count(0)
        assert tags[-1] == {"topics": ["파일럿", "행사", "예산"]}, tags
        await page.keyboard.press("Escape")
        await page.screenshot(path=f"{ARTIFACTS}/list-{width}.png")
        # The same history can be gathered by topic instead.
        await page.get_by_role("link", name="태그별", exact=True).click()
        await results.get_by_role("link", name="파일럿 회의 2건", exact=False).click()
        await expect(results.get_by_text("파일럿을 2주 연장하기로 함")).to_be_visible()
        await expect(results.get_by_text("검토 기준을 정함")).to_be_visible()
        await expect(results.get_by_text("[한빛전자] 파일럿 검토")).to_be_visible()
        # Renaming a tag changes every meeting that carries it. Deleting asks first.
        await page.get_by_role("link", name="태그 관리", exact=True).click()
        # A name merged by mistake can be split off again.
        await page.get_by_role("button", name="파일럿 이름 바꾸기").click()
        await page.screenshot(path=f"{ARTIFACTS}/split-{width}.png")
        await page.get_by_role("button", name="현장 시험 분리").click()
        await expect(page.get_by_text("‘현장 시험’을(를) 따로 씁니다.")).to_be_visible()
        assert rules.pop() == [{"from": "현장 시험", "to": "현장 시험"}]
        await expect(page.get_by_text("쓰지 않는 태그 1")).to_be_visible()
        # AI proposes, the owner decides. Nothing changes until it is applied.
        await page.get_by_role("button", name="AI로 정리").click()
        await expect(page.get_by_text("이렇게 묶을까요?", exact=False)).to_be_visible()
        await page.screenshot(path=f"{ARTIFACTS}/tidy-{width}.png")
        await page.get_by_role("checkbox", name="현장 적용", exact=False).uncheck()
        assert rules == []
        await page.get_by_role("button", name="적용", exact=True).click()
        await expect(page.get_by_text("태그를 정리했습니다.")).to_be_visible()
        assert rules == [[{"from": "예산", "to": ""}]], rules
        assert tags[-1] == {"topics": ["파일럿", "행사"]}, tags
        await page.get_by_role("link", name="전체 보기").click()
        await page.get_by_role("link", name="전체 회의", exact=True).click()
        await row.get_by_role("button", name="태그 편집").click()
        await editor.get_by_label("태그 추가").fill("예산")
        await editor.get_by_label("태그 추가").press("Enter")
        await expect(row.get_by_role("link", name="예산", exact=True)).to_be_visible()
        await page.keyboard.press("Escape")
        await page.get_by_role("link", name="태그 관리", exact=True).click()
        await page.get_by_role("button", name="예산 이름 바꾸기").click()
        await page.get_by_label("새 이름").fill("파일럿")
        await expect(page.get_by_text("이미 있는 ‘파일럿’", exact=False)).to_be_visible()
        await page.get_by_label("새 이름").fill("집행 예산")
        await page.screenshot(path=f"{ARTIFACTS}/manage-{width}.png")
        await page.get_by_label("새 이름").press("Enter")
        await expect(page.get_by_text("‘집행 예산’(으)로 바꿨습니다.", exact=False)).to_be_visible()
        assert tags[-1] == {"topics": ["파일럿", "행사", "집행 예산"]}, tags
        await page.get_by_role("button", name="집행 예산 삭제").click()
        count = len(tags)
        await expect(page.get_by_text("회의는 지워지지 않습니다.", exact=False)).to_be_visible()
        assert len(tags) == count
        await page.get_by_role("button", name="태그 삭제").click()
        await expect(page.get_by_role("button", name="집행 예산 삭제")).to_have_count(0)
        assert tags[-1] == {"topics": ["파일럿", "행사"]}, tags
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await page.get_by_role("searchbox", name="보관함 검색").fill("파일럿 연장")
        await page.get_by_role("button", name="검색", exact=True).click()
        topic = page.get_by_role("navigation", name="태그별 회의").get_by_role("link", name="파일럿")
        await topic.click()
        await expect(topic).to_have_attribute("aria-current", "true")
        await expect(page.get_by_role("heading", name="연장 승인")).to_be_visible()
        searched = [p for _, path, p in calls if path == "/archive" and p.get("q") == ["파일럿 연장"]]
        assert len(searched) == 2, "A topic filter must reuse the search it narrows"
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await page.get_by_role("searchbox", name="보관함 검색").fill(question)
        await page.get_by_role("button", name="검색", exact=True).click()
        await expect(page.get_by_text("일부 회의의 의미 검색을 준비하고 있습니다.")).to_be_visible()
        await expect(page.get_by_text("질문과 의미가 가까운 발언")).to_be_visible(timeout=12000)
        await expect(page.get_by_role("link", name="근거 발언 열기", exact=False)).to_be_visible()
        before = len(calls)
        await page.goto(BASE + "/archive/?relatedTo=earlier")
        await expect(page.get_by_text("기준 회의 · [한빛전자] 파일럿 검토")).to_be_visible()
        await expect(page.get_by_text("함께 다룬 주제 · 파일럿")).to_be_visible()
        await page.wait_for_timeout(500)
        revisit = [p for _, path, p in calls[before:] if path == "/archive"]
        assert revisit == [{"stamps": ["1"]}], f"A return visit must only check for changes: {revisit}"
        await page.get_by_role("link", name="근거 발언 열기", exact=False).click()
        card = page.locator('[data-message-id="first"].message-highlight')
        await expect(card).to_contain_text(SECOND["originalText"], timeout=20000)
        assert not any(method in ("POST", "DELETE") and path == "/meetings" for method, path, _ in calls)
        assert await page.evaluate("JSON.parse(localStorage.getItem('transmeet-settings')).showConversation") is False
        print(f"OK {width}px: customers, tags, paged search, semantic refresh and citation, topic filter, merged utterance")
    finally:
        await ctx.close()


async def main():
    os.makedirs(ARTIFACTS, exist_ok=True)
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        try:
            for width in (1280, 390):
                await scenario(browser, width)
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
