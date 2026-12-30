"""설정과 내보내기 창의 Notion 연결·저장 흐름을 가짜 API 로 확인한다.

NEXT_PUBLIC_API_ENDPOINT=<base>/__ui_api, 빈 Cognito 설정으로 Next 를 띄운 뒤:
TRANSMEET_TEST_URL=http://127.0.0.1:3197 python tests/notion_export_browser.py
"""
import asyncio
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.async_api import async_playwright, expect

BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3197").rstrip("/")
# 정적 빌드에서는 서비스 워커가 가짜 API 를 우회한다. 없는 것처럼 만들면 앱이 등록을 건너뛴다.
NO_SERVICE_WORKER = "delete Navigator.prototype.serviceWorker"

SHOTS = os.environ.get("TRANSMEET_SHOTS")
if urlparse(BASE).hostname not in ("127.0.0.1", "localhost", "::1"):
    raise ValueError("This fixture must run against a local test server")

MEETING = {
    "meetingId": "m1", "title": "주간 회의", "createdAt": "2026-12-23T01:00:00Z", "messageCount": 1,
    "summary": "# 결론\n\n- 출시 연기",
    "page": {"pageId": "minutes", "url": BASE + "/p/short", "fullUrl": BASE + "/p/full", "generatedAt": "2026-12-23T02:00:00Z"},
    "messages": [{"id": "a", "speaker": "speaker1", "originalText": "First words.", "translatedText": "첫 발언입니다.",
                  "detectedLanguage": "en", "targetLanguage": "ko", "timestamp": "2026-12-23T01:00:00Z"}],
}
SECOND = {**MEETING, "meetingId": "m2", "title": "다음 회의", "page": None}
PAGE_ID = "11111111-1111-4111-8111-111111111111"
PAGE_URL = "https://www.notion.so/" + PAGE_ID.replace("-", "")


async def check(browser, width):
    context = await browser.new_context(viewport={"width": width, "height": 800})
    await context.add_init_script(NO_SERVICE_WORKER)
    page = await context.new_page()
    page.set_default_timeout(10_000)
    errors, saves = [], []
    page.on("pageerror", lambda error: errors.append(str(error)))
    state = {"connection": {"connected": False, "oauth": True}, "exportContent": "both", "consent": "code=good", "record": {}, "polls": 0}

    async def api(route):
        path = urlparse(route.request.url).path.removeprefix("/__ui_api")
        method = route.request.method
        body = route.request.post_data_json if method in ("PUT", "POST") and route.request.post_data else {}
        status, result = 200, {}
        if path == "/archive":
            result = {"stamps": {}}
        elif path == "/me/notion":
            if method == "PUT" and body.get("token") == "bad":
                status, result = 400, {"error": "Notion이 이 토큰을 받지 않았습니다. 다시 복사해 주세요."}
            else:
                if method == "PUT" and "token" in body:
                    state["connection"] = {"connected": True, "oauth": True, "last4": "1234", "workspace": "우리 팀"}
                if method == "PUT" and "exportContent" in body:
                    state["exportContent"] = body["exportContent"]
                if method == "PUT" and "exportKind" in body:
                    state["exportKind"] = body["exportKind"]
                if method == "PUT" and "autoExport" in body:
                    state["autoExport"] = body["autoExport"]
                assert "targetUrl" not in body
                if method == "PUT" and "table" in body:
                    state["connection"].pop("table", None)
                    if body["table"]:
                        state["connection"]["table"] = {"id": body["table"], "title": "회의록 모음", "url": PAGE_URL}
                if method == "DELETE":
                    state["connection"] = {"connected": False, "oauth": True}
                result = dict(state["connection"])
                if "exportPreference" in parse_qs(urlparse(route.request.url).query):
                    result.update({key: state[key] for key in ("exportContent", "exportKind", "autoExport") if key in state})
        elif path == "/me/notion/oauth":
            if method == "POST":
                assert body["origin"] == BASE
                result = {"url": "https://api.notion.com/v1/oauth/authorize?state=s1", "state": "s1"}
            else:
                assert body["code"] == "good" and body["state"] == "s1" and body["timeZone"]
                result = state["connection"] = {"connected": True, "oauth": True, "workspace": "우리 팀"}
        elif path == "/me/notion/pages":
            query = parse_qs(urlparse(route.request.url).query)
            if "tables" in query:
                result = {"items": [{"id": "source", "url": PAGE_URL, "title": "회의록 모음", "kind": "data_source"}]}
            elif "inside" in query:
                parent = query["inside"][0]
                if parent == PAGE_ID:
                    result = {"items": [{"id": "t", "url": PAGE_URL + "#t", "title": "2026년", "kind": "block"},
                                        {"id": "team", "url": PAGE_URL + "/team", "title": "제품팀", "kind": "page", "hasChildren": True}]}
                elif parent == "team":
                    result = {"items": [{"id": "deep", "url": PAGE_URL + "/deep", "title": "주간 일정", "kind": "page", "hasChildren": True}]}
                else:
                    assert parent == "deep"
                    result = {"items": []}
            else:
                names = ["팀 회의록", "개인 메모"] + [f"문서 {i}" for i in range(12)]
                result = {"items": [{"id": PAGE_ID, "url": PAGE_URL, "title": name, "icon": "📒",
                                     "editedAt": datetime.now(timezone.utc).isoformat() if name == "팀 회의록" else "2025-12-01T03:00:00Z"}
                                    for name in names if query.get("q", [""])[0] in name]}
        elif path.endswith("/notion/schedule"):
            result = {"connected": state["connection"]["connected"], "candidates": []}
            if state.get("schedule"):
                result["selected"] = state["schedule"]
            if method == "POST":
                assert body["timeZone"] and "First words." in body["scheduleExcerpt"]
        elif path in ("/meetings/m1/notion", "/meetings/m2/notion"):
            if method == "PUT":
                if body["targetUrl"] is None:
                    state["record"].pop("destination", None)
                else:
                    state["record"]["destination"] = (
                        {"url": body["targetUrl"], "title": "2026년", "place": "inside"} if "#" in body["targetUrl"]
                        else {"url": body["targetUrl"], "title": "주간 일정" if body["targetUrl"].endswith("/deep") else "팀 회의록", "place": "page"})
            elif method == "POST":
                saves.append(body)
                state["polls"] = 0
                state["record"]["job"] = {"id": "j", "status": "running", "startedAt": "2026-12-23T02:00:00Z", "done": 0, "total": 0}
                status = 202
            elif state["record"].get("job", {}).get("status") == "running":
                state["polls"] += 1
                state["record"]["job"].update(done=5, total=10)
                if state["polls"] > 1:
                    state["record"]["job"]["status"] = "done"
                    state["record"]["saved"] = {"id": "s", "url": PAGE_URL + "#s", "kind": "inline", "savedAt": "2026-12-23T02:00:05Z"}
            result = state["record"]
        elif path == "/meetings" and method == "GET":
            result = [{key: meeting[key] for key in ("meetingId", "title", "createdAt", "messageCount")} for meeting in (MEETING, SECOND)]
        elif path in ("/meetings/m1/messages", "/meetings/m2/messages"):
            result = {"messages": MEETING["messages"]}
        elif path.startswith("/meetings"):
            result = SECOND if path.startswith("/meetings/m2") else MEETING
        elif path == "/me/summary-templates":
            result = {"templates": []}
        await route.fulfill(status=status, content_type="application/json", body=json.dumps(result))

    async def shot(name):
        if SHOTS:
            await page.screenshot(path=str(Path(SHOTS) / f"{name}-{width}.png"))

    async def consent(route):
        await route.fulfill(status=302, headers={
            "location": f"{BASE}/noprecache/notion-callback.html?{state['consent']}&state=s1"})

    await page.route("**/__ui_api/**", api)
    minutes_html = (
        "<main><p>회의록 고유 본문</p><figure><svg><title>출시 일정표</title>"
        "<desc>검토 후 출시</desc></svg><figcaption>12월 계획</figcaption></figure></main>"
    )
    await page.route("**/__ui_api/meetings/*/page?*", lambda route: route.fulfill(
        content_type="application/json", body=json.dumps({"html": minutes_html})))
    await context.route("https://api.notion.com/**", consent)
    await page.goto(BASE + "/?meeting=m1&from=archive", wait_until="domcontentloaded", timeout=60_000)
    await expect(page.get_by_role("tabpanel", name="요약", exact=True)).to_contain_text("출시 연기")

    # The recorder shortcut still offers both formats.
    await page.get_by_role("button", name="녹음 작업 더보기").click()
    await page.get_by_role("button", name="회의록 내보내기").click()
    dialog = page.get_by_role("dialog")
    await expect(dialog.get_by_role("button", name="Markdown 파일로 저장")).to_be_visible()
    await expect(dialog.get_by_text("토큰으로 연결")).to_be_visible()
    await dialog.get_by_role("button", name="닫기").click()

    await page.get_by_role("tab", name="회의 정보", exact=True).click()
    toolbar = page.get_by_role("group", name="회의록 저장 및 내보내기")
    await toolbar.get_by_role("button", name="회의록 내보내기").click()
    await expect(dialog.get_by_text("토큰으로 연결")).to_have_count(0)
    await page.evaluate("window.showSaveFilePicker = undefined")
    async with page.expect_download() as download_event:
        await dialog.get_by_role("button", name="Markdown 파일로 저장").click()
    download = await download_event.value
    assert download.suggested_filename.endswith(".md")
    file_text = (await download.path()).read_text()
    assert "출시 연기" in file_text and "회의록 고유 본문" in file_text
    await expect(dialog).to_have_count(0)

    async def open_export():
        await toolbar.get_by_role("button", name="Notion에 저장").click()
        notion = page.get_by_role("dialog", name="Notion에 저장")
        await expect(notion.get_by_role("button", name="Markdown 파일로 저장")).to_have_count(0)
        return notion

    dialog = await open_export()
    await dialog.get_by_text("토큰으로 연결").click()
    await dialog.get_by_label("Notion 토큰", exact=True).fill("bad")
    await dialog.get_by_role("button", name="연결", exact=True).click()
    await expect(dialog.get_by_role("alert")).to_contain_text("다시 복사해 주세요")
    await shot("connect")

    connect = dialog.get_by_role("button", name="Notion 연결하기")
    state["consent"] = "error=access_denied"
    async with page.expect_popup() as popup:
        await connect.click()
    await expect(dialog.get_by_text("Notion에서 연결을 취소했습니다.")).to_be_visible()
    assert (await popup.value).is_closed()
    state["consent"] = "code=good"
    async with page.expect_popup():
        await connect.click()
    pages = dialog.get_by_role("list", name="Notion 페이지")
    await expect(pages.get_by_role("listitem")).to_have_count(14)
    assert await page.evaluate("localStorage.getItem('transmeet-notion-oauth')") is None
    await expect(pages.get_by_role("listitem").first).to_contain_text("오늘")
    await expect(pages.get_by_role("listitem").nth(1)).to_contain_text("2025년 12월 1일")
    await shot("picker")
    await dialog.get_by_label("Notion 페이지 검색").fill("회의록")
    await expect(pages.get_by_role("listitem")).to_have_count(1)
    await dialog.get_by_role("button", name="팀 회의록 하위 항목 보기").click()
    await dialog.get_by_role("button", name="제품팀 하위 항목 보기").click()
    await dialog.get_by_role("button", name="주간 일정 하위 항목 보기").click()
    await expect(dialog.get_by_text("팀 회의록 › 제품팀 › 주간 일정")).to_be_visible()
    await expect(dialog.get_by_role("button", name="페이지 맨 아래")).to_be_enabled()
    await dialog.get_by_role("button", name="한 단계 위로").click()
    await dialog.get_by_role("button", name="주간 일정", exact=True).click()
    await expect(dialog.get_by_text("‘주간 일정’ 페이지 맨 아래")).to_be_visible()
    assert state["record"]["destination"]["url"].endswith("/deep")
    await dialog.get_by_role("button", name="바꾸기").click()
    await dialog.get_by_role("button", name="팀 회의록 하위 항목 보기").click()
    await shot("toggles")
    await dialog.get_by_role("list", name="Notion 하위 항목").get_by_role("button", name="2026년").click()
    await expect(dialog.get_by_text("‘2026년’ 안")).to_be_visible()
    await dialog.get_by_role("button", name="바꾸기").click()
    await pages.get_by_role("button", name="팀 회의록 오늘").click()
    await expect(dialog.get_by_text("‘팀 회의록’ 페이지 맨 아래")).to_be_visible()

    await expect(dialog.get_by_role("radio", name="요약", exact=True)).to_be_checked()
    await expect(dialog.get_by_role("group", name="저장할 내용").get_by_role("radio")).to_have_count(2)
    await dialog.get_by_role("switch", name="대화 전체 포함").click()
    await dialog.get_by_role("button", name="Notion에 저장").click()
    await expect(dialog.get_by_text("50%")).to_be_visible()
    await expect(dialog.get_by_text("Notion에 저장했습니다.")).to_be_visible()
    await expect(dialog.get_by_role("link", name="Notion에서 열기")).to_have_attribute("href", PAGE_URL + "#s")
    assert saves[0]["label"].endswith("주간 회의") and saves[0]["kind"] == "inline"
    assert "# 주간 회의" not in saves[0]["markdown"] and "출시 연기" in saves[0]["markdown"]
    assert MEETING["page"]["url"] in saves[0]["markdown"]
    assert "회의록 고유 본문" not in saves[0]["markdown"] and MEETING["page"]["fullUrl"] not in saves[0]["markdown"]
    assert "First words." in saves[0]["transcript"] and "First words." not in saves[0]["markdown"]
    assert "replace" not in saves[0]
    await shot("saved")

    await dialog.get_by_label("이전에 저장한 내용 교체").check()
    await expect(dialog.get_by_text("사이에 새로 적은 줄은 남습니다")).to_be_visible()
    await expect(dialog.get_by_label("새 하위 페이지로 만들기")).to_have_count(0)
    await dialog.get_by_label("토글로 접어서 추가").check()
    await dialog.get_by_role("radio", name="회의록", exact=True).check()
    await shot("replace")
    await dialog.get_by_role("button", name="Notion에 저장").click()
    await expect(dialog.get_by_text("Notion에 쓰는 중")).to_be_visible()
    assert saves[1]["replace"] is True and saves[1]["kind"] == "toggle"
    assert "회의록 고유 본문" in saves[1]["markdown"] and "출시 연기" not in saves[1]["markdown"]
    assert "출시 일정표" in saves[1]["markdown"] and "검토 후 출시" in saves[1]["markdown"] and "12월 계획" in saves[1]["markdown"]
    assert "<svg" not in saves[1]["markdown"]
    # 닫았다 열어도 진행 중인 저장을 이어서 보여 준다
    await dialog.get_by_role("button", name="닫기").click()
    dialog = await open_export()
    await expect(dialog.get_by_text("Notion에 저장했습니다.")).to_be_visible()
    await expect(dialog.get_by_role("radio", name="회의록", exact=True)).to_be_checked()
    await expect(dialog.get_by_label("펼쳐서 추가")).to_be_checked()  # 저장 창에서 고른 방식은 그때 한 번만 쓴다
    await dialog.get_by_role("button", name="바꾸기").click()
    await dialog.get_by_text("찾는 페이지가 없나요?").click()
    await dialog.get_by_label("페이지나 블록 링크로 지정").fill(PAGE_URL + "#x")
    await dialog.get_by_role("button", name="지정", exact=True).click()
    await expect(dialog.get_by_text("‘2026년’ 안")).to_be_visible()
    await dialog.get_by_label("새 하위 페이지로 만들기").check()
    await dialog.get_by_label("이전에 저장한 내용 교체").check()
    await expect(dialog.get_by_label("펼쳐서 추가")).to_be_checked()
    await dialog.get_by_label("새로 추가").check()
    await expect(dialog.get_by_label("새 하위 페이지로 만들기")).to_be_checked()
    await dialog.get_by_role("button", name="Notion에 저장").click()
    await expect(dialog.get_by_text("Notion에 쓰는 중")).to_be_visible()
    assert saves[2]["kind"] == "page" and "replace" not in saves[2]
    assert "회의록 고유 본문" in saves[2]["markdown"] and "출시 연기" not in saves[2]["markdown"]
    overflow = await page.evaluate("document.documentElement.scrollWidth > innerWidth")
    assert not overflow
    await dialog.get_by_role("button", name="닫기").click()

    # Connected meetings need no account-wide default. A one-off override never changes that default.
    state["record"] = {}
    state["connection"].pop("target", None)
    state["schedule"] = {"id": "event", "title": "고객 킥오프", "url": PAGE_URL + "#event",
                         "invitees": [], "purpose": "", "startsAt": ""}
    dialog = await open_export()
    await expect(dialog.get_by_role("link", name="고객 킥오프")).to_be_visible()
    await dialog.get_by_role("button", name="Notion에 저장").click()
    await expect(dialog.get_by_text("Notion에 쓰는 중")).to_be_visible()
    assert saves[-1]["scheduleEntryId"] == "event" and "targetUrl" not in saves[-1]
    assert saves[-1]["kind"] == "inline"
    await expect(dialog.get_by_text("Notion에 저장했습니다.")).to_be_visible()
    await dialog.get_by_role("button", name="바꾸기").click()
    await dialog.get_by_role("button", name="팀 회의록 오늘").click()
    await expect(dialog.get_by_text("이 회의의 저장 위치 · ‘팀 회의록’ 페이지 맨 아래")).to_be_visible()
    await dialog.get_by_role("button", name="Notion에 저장").click()
    await expect(dialog.get_by_text("Notion에 쓰는 중")).to_be_visible()
    assert saves[-1]["targetUrl"] == PAGE_URL and "scheduleEntryId" not in saves[-1]
    assert "target" not in state["connection"]
    await dialog.get_by_role("button", name="닫기").click()

    # Reopen in a different meeting after a reload. Missing minutes must not silently export just the summary.
    state["record"] = {}
    await page.goto(BASE + "/?meeting=m2&from=archive", wait_until="domcontentloaded")
    await expect(page.get_by_role("tabpanel", name="요약", exact=True)).to_contain_text("출시 연기")
    await page.get_by_role("tab", name="회의 정보", exact=True).click()
    dialog = await open_export()
    await expect(dialog.get_by_role("radio", name="회의록", exact=True)).to_be_checked()
    await expect(dialog.get_by_text("아직 생성된 회의록이 없어요.")).to_be_visible()
    await expect(dialog.get_by_label("펼쳐서 추가")).to_be_checked()
    await expect(dialog.get_by_role("button", name="Notion에 저장")).to_be_disabled()
    await dialog.get_by_role("radio", name="요약", exact=True).check()
    await expect(dialog.get_by_role("button", name="Notion에 저장")).to_be_enabled()
    assert state["exportContent"] == "summary"
    await dialog.get_by_role("button", name="Notion에 저장").click()
    await expect(dialog.get_by_text("Notion에 저장했습니다.")).to_be_visible()
    assert saves[-1]["kind"] == "inline" and "replace" not in saves[-1]
    await dialog.get_by_label("새 하위 페이지로 만들기").check()
    await dialog.get_by_role("button", name="닫기").click()
    dialog = await open_export()
    await expect(dialog.get_by_role("radio", name="요약", exact=True)).to_be_checked()
    await expect(dialog.get_by_label("펼쳐서 추가")).to_be_checked()
    assert "exportKind" not in state
    await dialog.get_by_role("button", name="닫기").click()

    await page.get_by_role("button", name="설정", exact=True).locator("visible=true").click()
    if width < 1024:
        await page.get_by_role("button", name="전체 설정").click()
    settings = page.get_by_role("dialog")
    await settings.get_by_role("tab", name="계정·연결", exact=True).click()
    await expect(settings.get_by_text("연결됨 · 우리 팀")).to_be_visible()
    await settings.get_by_text("연결됨 · 우리 팀").scroll_into_view_if_needed()
    await expect(settings.get_by_role("button", name="허용할 페이지 변경")).to_be_visible()
    await expect(settings.get_by_label("Notion 페이지 검색")).to_have_count(0)
    await expect(settings.get_by_label("펼쳐서 추가")).to_be_checked()
    await settings.get_by_label("토글로 접어서 추가").check()
    auto = settings.get_by_role("switch", name="요약이 만들어지면 자동 저장")
    await expect(auto).to_have_attribute("aria-checked", "false")
    await expect(auto).to_be_enabled()
    await auto.click()
    await expect(auto).to_have_attribute("aria-checked", "true")
    await expect(auto).to_be_enabled()
    assert state["exportKind"] == "toggle" and state["autoExport"] is True
    await auto.scroll_into_view_if_needed()
    await shot("settings")
    await settings.get_by_role("button", name="설정 닫기").click()
    dialog = await open_export()
    await expect(dialog.get_by_label("토글로 접어서 추가")).to_be_checked()
    await shot("default-kind")
    await dialog.get_by_role("button", name="닫기").click()

    async def open_settings():
        await page.get_by_role("button", name="설정", exact=True).locator("visible=true").click()
        if width < 1024:
            await page.get_by_role("button", name="전체 설정").click()
        await settings.get_by_role("tab", name="계정·연결", exact=True).click()

    # 테이블을 기본 위치로 정하면 방식 대신 테이블에 한 행씩 저장한다
    await open_settings()
    await settings.get_by_label("내가 고른 테이블에 회의마다 한 행씩").check()
    await expect(settings.get_by_label("토글로 접어서 추가")).to_have_count(0)
    tables = settings.get_by_role("list", name="Notion 테이블")
    await tables.scroll_into_view_if_needed()
    await shot("table-picker")
    await tables.get_by_role("button", name="회의록 모음").click()
    await expect(settings.get_by_role("link", name="회의록 모음")).to_be_visible()
    await expect(settings.get_by_text("일정이 없는 회의도 저장돼요")).to_be_visible()
    await shot("table-settings")
    assert not await page.evaluate("document.documentElement.scrollWidth > innerWidth")
    await settings.get_by_role("button", name="설정 닫기").click()
    state["record"] = {}
    dialog = await open_export()
    await expect(dialog.get_by_text("테이블에 새 행으로")).to_be_visible()
    await expect(dialog.get_by_label("펼쳐서 추가")).to_have_count(0)
    await shot("table-export")
    await dialog.get_by_role("button", name="일정 위치로").click()
    await expect(dialog.get_by_role("link", name="고객 킥오프")).to_be_visible()
    await expect(dialog.get_by_label("토글로 접어서 추가")).to_be_checked()
    await dialog.get_by_role("button", name="테이블로").click()
    await dialog.get_by_role("button", name="Notion에 저장").click()
    await expect(dialog.get_by_text("Notion에 저장했습니다.")).to_be_visible()
    assert saves[-1]["tableId"] == "source" and "scheduleEntryId" not in saves[-1] and "targetUrl" not in saves[-1]
    await dialog.get_by_role("button", name="닫기").click()
    await open_settings()
    await settings.get_by_label("연결된 일정 페이지").click()
    await expect(settings.get_by_label("토글로 접어서 추가")).to_be_checked()
    assert "table" not in state["connection"]
    await settings.get_by_role("button", name="설정 닫기").click()
    await page.get_by_role("button", name="설정", exact=True).locator("visible=true").click()
    if width < 1024:
        await page.get_by_role("button", name="전체 설정").click()
    await settings.get_by_role("tab", name="계정·연결", exact=True).click()
    await settings.get_by_role("button", name="연결 해제").click()
    await expect(settings.get_by_role("button", name="Notion 연결하기")).to_be_visible()
    await settings.get_by_role("button", name="설정 닫기").click()
    shortcut = page.get_by_role("button", name="Notion 연결 설정")
    await shortcut.click()
    await expect(settings.get_by_role("tab", name="계정·연결")).to_have_attribute("aria-selected", "true")
    await expect(settings.get_by_role("region", name="Notion 연결")).to_be_focused()
    await expect(settings.get_by_text("Notion 연결", exact=True)).to_be_in_viewport()
    await page.keyboard.press("Escape")
    await expect(shortcut).to_be_focused()
    assert not errors, errors
    await context.close()
    print(f"ok {width}")


async def main():
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        await asyncio.gather(*(check(browser, width) for width in (1280, 390)))
        await browser.close()


asyncio.run(main())
