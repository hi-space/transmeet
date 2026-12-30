"""Run against a local Next server with NEXT_PUBLIC_API_ENDPOINT=<base>/__ui_api and Cognito/WS disabled."""
import asyncio
import os
import re
from urllib.parse import parse_qs, quote, urlparse

from playwright.async_api import async_playwright, expect


ARTIFACTS = os.environ.get("TRANSMEET_TEST_ARTIFACTS", "/tmp/transmeet-archive")
BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3100").rstrip("/")
MEETING = {"meetingId": "pilot", "title": "[한빛전자] 연장 승인", "group": "한빛전자", "createdAt": "2026-12-01T12:00:00Z", "messageCount": 2}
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
            earlier = {**ROW, "meetingId": "earlier", "title": "[한빛전자] 파일럿 검토", "group": "한빛전자", "createdAt": "2026-11-20T12:00:00Z",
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
        results = page.get_by_role("region", name="검색 결과")
        await expect(page.get_by_role("heading", name="전체 회의")).to_be_visible()
        await expect(results.get_by_role("article")).to_have_count(2)
        assert sum(path == "/archive" for _, path, _ in calls) == 2, "First visit: one stamp check, one download"
        archive_calls = sum(path == "/archive" for _, path, _ in calls)
        # Every meeting is a card with its topics and decisions.
        await expect(results.get_by_text("현장 적용이 늦어 기간이 모자란다는 의견")).to_be_visible()
        await expect(results.get_by_role("article").get_by_text("파일럿을 2주 연장하기로 함")).to_be_visible()
        await page.screenshot(path=f"{ARTIFACTS}/cards-{width}.png")
        groups = page.get_by_role("navigation", name="그룹별 회의")
        await groups.get_by_role("link", name="한빛전자").click()
        await expect(page.get_by_role("heading", name="한빛전자 2건")).to_be_visible()
        await page.get_by_role("navigation", name="태그별 회의").get_by_role("link", name="내부").click()
        await expect(page.get_by_role("heading", name="한빛전자 · 내부 1건")).to_be_visible()
        await expect(results.get_by_role("article").get_by_text("검토 기준을 정함")).to_be_visible()
        await expect(results.get_by_role("article").get_by_text("파일럿을 2주 연장하기로 함")).to_have_count(0)
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await page.get_by_role("link", name="전체 보기").click()
        await expect(page.get_by_role("heading", name="연장 승인")).to_be_visible()
        assert sum(path == "/archive" for _, path, _ in calls) == archive_calls, "Browsing needs no request"
        # Quick edits build on each other, then the list shows what was saved.
        row = page.get_by_role("article", name="연장 승인")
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
        # An address saved before the redesign still opens.
        await page.goto(BASE + "/archive/?topic=" + quote("파일럿") + "&view=topics")
        await expect(page.get_by_role("heading", name="파일럿 2건")).to_be_visible()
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
        # Until the search page is up, tag links still lead to the page before it.
        await expect(page.get_by_role("link", name="검색 조건 해제", exact=False)).to_be_visible()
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


def meeting(id, title, created, tags, decisions=()):
    # Labelled fixtures are meetings whose group was chosen.
    group = {"group": title[1:title.index("]")]} if title.startswith("[") else {}
    return {"meetingId": id, "title": title, **group, "createdAt": created, "overview": "개요", "evidence": [],
            "topics": [{"key": t, "label": t} for t in tags], "remainingVocabulary": "", "vocabularyTruncated": False,
            "digest": {"topics": [], "decisions": list(decisions)}}


async def filters(browser, width):
    """Groups and tags are chosen independently, and a card shows what resembles it."""
    docs = {d["meetingId"]: d for d in (
        meeting("a", "[한빛전자] 구조 검토", "2026-12-20T03:00:00Z", ["평가", "보안"], ["평가부터 시작함"]),
        meeting("b", "[누리은행] 검색 개선", "2026-12-18T03:00:00Z", ["평가"], ["표를 통째로 색인함"]),
        meeting("c", "[한빛전자] 비용 점검", "2026-11-18T03:00:00Z", ["비용"], ["야간 용량을 줄임"]),
        # No group was chosen: the label is only part of the title.
        {**meeting("d", "그룹 없는 회의", "", [], []), "title": "[한빛전자] 그룹 없는 회의"},
    )}
    ctx = await browser.new_context(viewport={"width": width, "height": 860}, service_workers="block")
    page = await ctx.new_page()

    async def api(route):
        params = parse_qs(urlparse(route.request.url).query)
        await route.fulfill(json={"stamps": {i: "v" for i in docs}} if "stamps" in params
                            else {"entries": {i: {"stamp": "v", "doc": docs[i]} for i in params.get("ids", [""])[0].split(",") if i}})

    await ctx.route("**/__ui_api/**", api)
    try:
        await page.goto(BASE + "/archive/")
        groups = page.get_by_role("navigation", name="그룹별 회의")
        tags = page.get_by_role("navigation", name="태그별 회의")
        cards = page.get_by_role("region", name="검색 결과").get_by_role("article")
        await expect(cards).to_have_count(4)
        await expect(page.get_by_role("link", name="녹음 화면")).to_have_count(0)
        if width < 640:
            tag_box = await tags.bounding_box()
            assert tag_box["y"] + tag_box["height"] <= (await cards.first.bounding_box())["y"], "Filters overlap the cards"
        await page.get_by_role("link", name="TransMeet 회의 화면으로 이동").click()
        await page.wait_for_url(lambda url: urlparse(url).path == "/")
        await page.goto(BASE + "/archive/")
        await expect(cards).to_have_count(4)
        await tags.get_by_role("link", name="평가 2").click()
        await expect(cards).to_have_count(2)
        # The other list keeps every name. Only its counts follow.
        await expect(groups.get_by_role("link")).to_have_text(["전체2", "한빛전자1", "누리은행1"])
        await groups.get_by_role("link", name="한빛전자").click()
        await expect(cards).to_have_count(1)
        await expect(tags.get_by_role("link", name="비용 1")).to_be_visible()
        await groups.get_by_role("link", name="누리은행").click()
        await expect(page.get_by_role("heading", name="누리은행 · 평가 1건")).to_be_visible()
        await expect(tags.get_by_role("link", name="평가")).to_have_attribute("aria-current", "true")
        # Tags add up: a meeting needs only one of them.
        await page.get_by_role("link", name="전체 보기").click()
        await tags.get_by_role("link", name="평가 2").click()
        await tags.get_by_role("link", name="비용 1").click()
        await expect(page.get_by_role("heading", name="평가, 비용 3건")).to_be_visible()
        await expect(tags.locator("[aria-current]")).to_have_count(2)
        await page.screenshot(path=f"{ARTIFACTS}/tags-{width}.png")
        await page.reload()
        await expect(cards).to_have_count(3)
        await page.get_by_role("link", name="태그 조건 해제 · 평가").click()
        await expect(page.get_by_role("heading", name="비용 1건")).to_be_visible()
        await tags.get_by_role("link", name="1개 선택 해제").click()
        await expect(cards).to_have_count(4)
        await tags.get_by_role("link", name="비용 1").click()
        await groups.get_by_role("link", name="누리은행").click()
        await expect(page.get_by_text("검색 조건에 맞는 회의가 없습니다.")).to_be_visible()
        await page.get_by_role("link", name="그룹 조건 해제", exact=False).click()
        await expect(page.get_by_role("heading", name="비용 1건")).to_be_visible()
        await page.get_by_role("link", name="전체 보기").click()
        # A period narrows everything else and can be cleared like any other condition.
        await page.goto(BASE + "/archive/?period=2026-11")
        await expect(cards).to_have_count(1)
        await expect(groups.get_by_role("link")).to_have_text(["전체1", "한빛전자1", "누리은행0"])
        await page.get_by_role("link", name="기간 조건 해제", exact=False).click()
        await expect(cards).to_have_count(4)
        if width >= 1280:
            for name, edge, delta in (("거르기 너비 조절", "right", 60), ("한눈에 보기 너비 조절", "left", -80)):
                handle = page.get_by_role("separator", name=name)
                before = int(await handle.get_attribute("aria-valuenow"))
                box = await handle.bounding_box()
                x, y = box["x"] + box["width"] / 2, box["y"] + 200
                await page.mouse.move(x, y)
                await page.mouse.down()
                await page.mouse.move(x + delta, y, steps=4)
                await page.mouse.up()
                await expect(handle).to_have_attribute("aria-valuenow", str(before + abs(delta)))
                await page.reload()
                await expect(handle).to_have_attribute("aria-valuenow", str(before + abs(delta)))
                await page.screenshot(path=f"{ARTIFACTS}/resized-{edge}.png")
                await handle.dblclick()
                await expect(handle).to_have_attribute("aria-valuenow", str(before))
            await page.get_by_role("link", name="11월 회의 1건").click()
            await expect(page.get_by_role("link", name="12월 회의 2건")).to_be_visible()
            await expect(cards).to_have_count(1)
            await page.get_by_role("link", name="전체 보기").click()
        # Similar meetings come from every group, decisions from the same one.
        card = page.get_by_role("article", name="구조 검토")
        await card.get_by_role("button", name="비슷한 회의 1").click()
        similar = page.get_by_role("region", name="비슷한 회의")
        await expect(similar.get_by_role("link")).to_have_attribute("href", re.compile("meeting=b"))
        await expect(similar).to_contain_text("결정: 표를 통째로 색인함")
        await expect(page.get_by_role("region", name="같은 그룹의 결정")).to_contain_text("야간 용량을 줄임")
        await page.screenshot(path=f"{ARTIFACTS}/selected-{width}.png")
        # Filtering the chosen card away returns to the overview.
        await groups.get_by_role("link", name="누리은행").click()
        await expect(cards).to_have_count(1)
        await expect(similar).to_have_count(0)
        if width < 1280:
            await page.get_by_text("한눈에 보기", exact=True).click()
        recent = page.get_by_role("region", name="최근 결정")
        await expect(recent.get_by_role("link")).to_have_count(1)
        await expect(recent).to_contain_text("표를 통째로 색인함")
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        print(f"OK {width}px: independent filters, similar meetings, overview")
    finally:
        await ctx.close()


async def many_groups(browser, width):
    """A long group list stays short until it is opened, and never hides the chosen group."""
    docs = {f"g{i}": meeting(f"g{i}", f"[고객 {i:02d}] 검토", f"2026-12-{28 - i:02d}T03:00:00Z", ["평가"], ["정함"]) for i in range(20)}
    ctx = await browser.new_context(viewport={"width": width, "height": 860}, service_workers="block")
    page = await ctx.new_page()

    async def api(route):
        params = parse_qs(urlparse(route.request.url).query)
        await route.fulfill(json={"stamps": {i: "v" for i in docs}} if "stamps" in params
                            else {"entries": {i: {"stamp": "v", "doc": docs[i]} for i in params.get("ids", [""])[0].split(",") if i}})

    await ctx.route("**/__ui_api/**", api)
    try:
        await page.goto(BASE + "/archive/")
        groups = page.get_by_role("navigation", name="그룹별 회의")
        await expect(groups.get_by_role("link")).to_have_count(7)
        await page.screenshot(path=f"{ARTIFACTS}/groups-{width}.png")
        await groups.get_by_role("button", name="그룹 14개 더 보기").click()
        await expect(groups.get_by_role("link")).to_have_count(21)
        assert (await groups.bounding_box())["height"] < 440, "An open group list must not push the tags away"
        await page.screenshot(path=f"{ARTIFACTS}/groups-open-{width}.png")
        await groups.get_by_role("searchbox", name="그룹 찾기").fill("없는 이름")
        await expect(groups.get_by_text("일치하는 이름이 없습니다.")).to_be_visible()
        await groups.get_by_role("searchbox", name="그룹 찾기").fill("15")
        await groups.get_by_role("link", name="고객 15").click()
        await expect(page.get_by_role("heading", name="고객 15 1건")).to_be_visible()
        await groups.get_by_role("button", name="그룹 접기").click()
        await expect(groups.get_by_role("link")).to_have_count(8)
        await expect(groups.get_by_role("link", name="고객 15")).to_have_attribute("aria-current", "true")
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        print(f"OK {width}px: long group list")
    finally:
        await ctx.close()


async def ask_and_groups(browser, width):
    ctx = await browser.new_context(viewport={"width": width, "height": 860}, service_workers="block")
    page = await ctx.new_page()
    asked, titles, chosen, grouped = [], {}, {}, []
    docs = [meeting("a", "[한빛전자] 연장 승인", "2026-12-01T12:00:00Z", ["파일럿"], ["파일럿을 연장하기로 함"]),
            meeting("b", "파일럿 후속", "2026-12-02T12:00:00Z", ["파일럿"]),
            meeting("c", "면접", "2026-12-03T12:00:00Z", ["채용"])]

    async def api(route):
        path = urlparse(route.request.url).path.removeprefix("/__ui_api")
        params = parse_qs(urlparse(route.request.url).query)
        status, data = 200, {}
        if path == "/archive" and "stamps" in params:
            data = {"stamps": {d["meetingId"]: titles.get(d["meetingId"], "v0") for d in docs}}
        elif path == "/archive" and "ids" in params:
            data = {"entries": {d["meetingId"]: {"stamp": titles.get(d["meetingId"], "v0"),
                                                 "doc": {**d, "title": titles.get(d["meetingId"], d["title"]),
                                                         **({"group": chosen[d["meetingId"]]} if d["meetingId"] in chosen else {})}} for d in docs}}
        elif path == "/archive":
            data = {"results": [], "topics": []}
        elif path == "/archive/ask":
            asked.append(route.request.post_data_json)
            if len(asked) == 1:
                status, data = 503, {"error": "답변을 만들지 못했습니다. 다시 시도해 주세요."}
            else:
                data = {"answer": "2주 **연장**하기로 했습니다 [1](#cite-1). ![x](https://evil.example/a.png) [밖](https://evil.example)",
                        "meetings": 3, "sources": [{"kind": "utterance", "meetingId": "a", "title": docs[0]["title"],
                        "createdAt": docs[0]["createdAt"], "messageId": "m1", "timestamp": "2026-12-01T12:01:00Z", "quote": "2주 연장합시다."}]}
        elif path == "/archive/groups":
            ids = route.request.post_data_json["meetingIds"]
            grouped.append(ids)
            data = {"suggestions": {i: {"name": "한빛전자", "reason": "같은 파일럿이 이어짐"} if i == "b" else None for i in ids}}
        elif path == "/archive/tags":
            data = {"rules": {}}
        elif path == "/meetings/b/title" or (path == "/meetings/b" and route.request.method in ("PUT", "PATCH")):
            titles["b"] = route.request.post_data_json["title"]
            chosen["b"] = route.request.post_data_json["group"]
        await route.fulfill(status=status, json=data)

    await ctx.route("**/__ui_api/**", api)
    outside = []
    page.on("request", lambda r: outside.append(r.url) if "evil.example" in r.url else None)
    try:
        await page.goto(BASE + "/archive/")
        await page.get_by_role("searchbox", name="보관함 검색").fill("언제까지 연장했지?")
        await page.get_by_role("button", name="질문하기").click()
        card = page.get_by_role("region", name="질문 답변")
        await expect(card.get_by_role("alert")).to_contain_text("답변을 만들지 못했습니다")
        await card.get_by_role("button", name="다시 묻기").click()
        await expect(card.get_by_text("2주 연장하기로 했습니다")).to_be_visible()
        await expect(card.get_by_role("link", name="근거 1", exact=False)).to_have_attribute("href", re.compile("a.*m1"))
        assert await card.locator("img").count() == 0 and await card.get_by_role("link", name="밖").count() == 0
        assert all("meetingIds" not in a for a in asked), asked
        await page.screenshot(path=f"{ARTIFACTS}/ask-{width}.png")
        await page.get_by_role("navigation", name="그룹별 회의").get_by_role("link", name="한빛전자").click()
        again = card.get_by_role("button", name="바뀐 조건으로 답변 받기")
        await expect(again).to_be_visible()
        assert len(asked) == 2, "Changing a filter must not ask by itself"
        await again.click()
        await expect(card.get_by_text("2주 연장하기로 했습니다")).to_be_visible()
        assert asked[-1]["meetingIds"] == ["a"], asked
        await page.go_back()
        await expect(card.get_by_text("2주 연장하기로 했습니다")).to_be_visible()
        assert len(asked) == 3, "An answer already received must be reused"

        await page.goto(BASE + "/archive/")
        row = page.get_by_role("article", name="파일럿 후속")
        await row.get_by_role("button", name="태그 편집").click()
        await expect(row.get_by_role("button", name="추천 · 한빛전자", exact=False)).to_be_visible()
        await page.screenshot(path=f"{ARTIFACTS}/suggest-{width}.png")
        assert grouped == [["b"]], grouped
        await page.keyboard.press("Escape")
        await page.get_by_role("link", name="태그 관리", exact=True).click()
        await page.get_by_role("button", name="그룹 추천 받기").click()
        await expect(page.get_by_text("같은 파일럿이 이어짐")).to_be_visible()
        assert sorted(grouped[-1]) == ["b", "c"] and not titles
        await page.screenshot(path=f"{ARTIFACTS}/groups-{width}.png")
        await page.get_by_role("button", name="1건에 그룹 붙이기").click()
        await expect(page.get_by_text("회의 1건에 그룹을 붙였습니다.")).to_be_visible()
        assert titles == {"b": "[한빛전자] 파일럿 후속"} and chosen == {"b": "한빛전자"}, (titles, chosen)
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert not outside, outside
        print(f"OK {width}px: ask, retry, narrowed ask, reuse, group suggestions")
    finally:
        await ctx.close()


async def main():
    os.makedirs(ARTIFACTS, exist_ok=True)
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        try:
            await asyncio.gather(*(run(browser, width) for run in (scenario, filters, many_groups, ask_and_groups) for width in (1280, 390)))
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
