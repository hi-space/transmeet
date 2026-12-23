"""설정과 내보내기 창의 Notion 연결·저장 흐름을 가짜 API 로 확인한다.

NEXT_PUBLIC_API_ENDPOINT=<base>/__ui_api, 빈 Cognito 설정으로 Next 를 띄운 뒤:
TRANSMEET_TEST_URL=http://127.0.0.1:3197 python tests/notion_export_browser.py
"""
import asyncio
import json
import os
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright, expect

BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3197").rstrip("/")
SHOTS = os.environ.get("TRANSMEET_SHOTS")
if urlparse(BASE).hostname not in ("127.0.0.1", "localhost", "::1"):
    raise ValueError("This fixture must run against a local test server")

MEETING = {
    "meetingId": "m1", "title": "주간 회의", "createdAt": "2026-12-23T01:00:00Z", "messageCount": 1,
    "summary": "# 결론\n\n- 출시 연기",
    "messages": [{"id": "a", "speaker": "speaker1", "originalText": "First words.", "translatedText": "첫 발언입니다.",
                  "detectedLanguage": "en", "targetLanguage": "ko", "timestamp": "2026-12-23T01:00:00Z"}],
}
PAGE_URL = "https://www.notion.so/11111111111141118111111111111111"


async def check(browser, width):
    context = await browser.new_context(viewport={"width": width, "height": 800}, service_workers="block")
    page = await context.new_page()
    page.set_default_timeout(10_000)
    errors, saves = [], []
    page.on("pageerror", lambda error: errors.append(str(error)))
    state = {"connection": {"connected": False}, "record": {}, "polls": 0}

    async def api(route):
        path = urlparse(route.request.url).path.removeprefix("/__ui_api")
        method = route.request.method
        body = route.request.post_data_json if method in ("PUT", "POST") and route.request.post_data else {}
        status, result = 200, {}
        if path == "/me/notion":
            if method == "PUT" and body.get("token") == "bad":
                status, result = 400, {"error": "Notion이 이 토큰을 받지 않았습니다. 다시 복사해 주세요."}
            else:
                if method == "PUT" and "token" in body:
                    state["connection"] = {"connected": True, "last4": "1234", "workspace": "우리 팀"}
                if method == "PUT" and "targetUrl" in body:
                    state["connection"]["target"] = {"url": body["targetUrl"], "title": "팀 회의록", "place": "page"}
                if method == "DELETE":
                    state["connection"] = {"connected": False}
                result = state["connection"]
        elif path == "/meetings/m1/notion":
            if method == "POST":
                saves.append(body)
                state["polls"] = 0
                state["record"]["job"] = {"id": "j", "status": "running", "startedAt": "2026-12-23T02:00:00Z", "done": 0, "total": 0}
                status = 202
            elif state["record"].get("job", {}).get("status") == "running":
                state["polls"] += 1
                state["record"]["job"].update(done=5, total=10)
                if state["polls"] > 1:
                    state["record"]["job"]["status"] = "done"
                    state["record"]["saved"] = {"id": "s", "url": PAGE_URL + "#s", "kind": "toggle", "savedAt": "2026-12-23T02:00:05Z"}
            result = state["record"]
        elif path == "/meetings" and method == "GET":
            result = [{key: MEETING[key] for key in ("meetingId", "title", "createdAt", "messageCount")}]
        elif path == "/meetings/m1/messages":
            result = {"messages": MEETING["messages"]}
        elif path.startswith("/meetings"):
            result = MEETING
        elif path == "/me/summary-templates":
            result = {"templates": []}
        await route.fulfill(status=status, content_type="application/json", body=json.dumps(result))

    async def shot(name):
        if SHOTS:
            await page.screenshot(path=str(Path(SHOTS) / f"{name}-{width}.png"))

    await page.route("**/__ui_api/**", api)
    await page.goto(BASE + "/?meeting=m1", wait_until="domcontentloaded", timeout=60_000)
    await expect(page.get_by_text("First words.", exact=True)).to_be_visible(timeout=30_000)

    async def open_export():
        await page.get_by_role("button", name="녹음 작업 더보기").click()
        await page.get_by_role("button", name="회의록 내보내기").click()
        return page.get_by_role("dialog")

    dialog = await open_export()
    await dialog.get_by_role("button", name="Notion 연결하기").click()
    await dialog.get_by_label("Notion 토큰", exact=True).fill("bad")
    await dialog.get_by_role("button", name="연결", exact=True).click()
    await expect(dialog.get_by_role("alert")).to_contain_text("다시 복사해 주세요")
    await shot("connect")
    await dialog.get_by_label("Notion 토큰", exact=True).fill("ntn_good")
    await dialog.get_by_role("button", name="연결", exact=True).click()
    await dialog.get_by_label("회의록을 넣을 페이지나 블록의 링크").fill(PAGE_URL)
    await dialog.get_by_role("button", name="저장", exact=True).click()
    await expect(dialog.get_by_text("‘팀 회의록’ 페이지 맨 아래")).to_be_visible()

    await dialog.get_by_role("switch", name="대화 전체 포함").click()
    await dialog.get_by_role("button", name="Notion에 저장").click()
    await expect(dialog.get_by_text("50%")).to_be_visible()
    await expect(dialog.get_by_text("Notion에 저장했습니다.")).to_be_visible()
    await expect(dialog.get_by_role("link", name="Notion에서 열기")).to_have_attribute("href", PAGE_URL + "#s")
    assert saves[0]["label"].endswith("주간 회의") and saves[0]["kind"] == "toggle"
    assert "# 주간 회의" not in saves[0]["markdown"] and "출시 연기" in saves[0]["markdown"]
    assert "First words." in saves[0]["transcript"] and "First words." not in saves[0]["markdown"]
    assert "replace" not in saves[0] and "targetUrl" not in saves[0]
    await shot("saved")

    await dialog.get_by_label("이전에 저장한 내용 교체").check()
    await expect(dialog.get_by_text("직접 적은 메모도")).to_be_visible()
    await shot("replace")
    await dialog.get_by_role("button", name="Notion에 저장").click()
    await expect(dialog.get_by_text("Notion에 쓰는 중")).to_be_visible()
    assert saves[1]["replace"] is True
    # 닫았다 열어도 진행 중인 저장을 이어서 보여 준다
    await dialog.get_by_role("button", name="닫기").click()
    dialog = await open_export()
    await expect(dialog.get_by_text("Notion에 저장했습니다.")).to_be_visible()
    await dialog.get_by_label("다른 위치에 저장").fill(PAGE_URL + "#x")
    await dialog.get_by_label("새 하위 페이지로 만들기").check()
    await dialog.get_by_role("button", name="Notion에 저장").click()
    await expect(dialog.get_by_text("Notion에 쓰는 중")).to_be_visible()
    assert saves[2]["kind"] == "page" and saves[2]["targetUrl"] == PAGE_URL + "#x" and "replace" not in saves[2]
    overflow = await page.evaluate("document.documentElement.scrollWidth > innerWidth")
    assert not overflow
    await dialog.get_by_role("button", name="닫기").click()

    await page.get_by_role("button", name="설정", exact=True).locator("visible=true").click()
    if width < 1024:
        await page.get_by_role("button", name="전체 설정").click()
    settings = page.get_by_role("dialog")
    await expect(settings.get_by_text("연결됨 · 우리 팀")).to_be_visible()
    await settings.get_by_text("연결됨 · 우리 팀").scroll_into_view_if_needed()
    await shot("settings")
    await settings.get_by_role("button", name="연결 해제").click()
    await expect(settings.get_by_label("Notion 토큰", exact=True)).to_be_visible()
    assert not errors, errors
    await context.close()
    print(f"ok {width}")


async def main():
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        await asyncio.gather(*(check(browser, width) for width in (1280, 390)))
        await browser.close()


asyncio.run(main())
