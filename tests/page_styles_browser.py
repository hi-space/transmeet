"""Exercise the page style choice with mocked API/WebSocket traffic.

Build or run the app with NEXT_PUBLIC_API_ENDPOINT=<base>/__ui_api and
NEXT_PUBLIC_WS_ENDPOINT=ws://<host>/__ui_ws, then:
TRANSMEET_TEST_URL=http://127.0.0.1:3187 python tests/page_styles_browser.py
"""
import asyncio
import json
import os
from urllib.parse import urlparse

from playwright.async_api import async_playwright, expect

BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3187").rstrip("/")
SOCKET = """
window.__sent = [];
const NativeWebSocket = window.WebSocket;
window.WebSocket = class {
  static OPEN = 1; static CLOSED = 3; static CONNECTING = 0;
  readyState = 0;
  constructor(url, protocols) {
    if (!url.includes('/__ui_ws')) return new NativeWebSocket(url, protocols);
    setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0);
  }
  send(raw) { if (typeof raw === 'string') window.__sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; this.onclose?.({code: 1000}); }
};
"""


async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        context = await browser.new_context(viewport={"width": 1280, "height": 900})
        await context.add_init_script("delete Navigator.prototype.serviceWorker")
        await context.add_init_script(SOCKET)
        page = await context.new_page()
        page.set_default_timeout(8000)
        errors, saves, fail = [], [], {"on": False}
        page.on("pageerror", lambda e: errors.append(str(e)))
        records = {}
        for i in (1, 2):
            records[f"meeting-{i}"] = {
                "meetingId": f"meeting-{i}", "title": f"스타일 회의 {i}", "createdAt": f"2026-10-28T0{i}:00:00Z", "messageCount": 1,
                "messages": [{"id": f"m{i}", "speaker": "speaker1", "originalText": "견적을 보내 주세요", "translatedText": "",
                              "timestamp": "2026-10-28T00:01:00Z"}]}
        records["meeting-2"].update(pageStyle="business", page={
            "pageId": "p", "url": BASE + "/p/meeting-2/p.html", "title": "x", "generatedAt": "2026-10-28T03:00:00Z", "style": "business"})

        async def api(route):
            req = route.request
            path, status = urlparse(req.url).path.removeprefix("/__ui_api"), 200
            if req.method == "GET" and path == "/meetings":
                result = [{k: m[k] for k in ("meetingId", "title", "createdAt", "messageCount")} for m in records.values()]
            elif req.method == "GET" and path.endswith("/messages"):
                result = {"messages": records[path.split("/")[2]]["messages"]}
            elif req.method == "GET" and path.startswith("/meetings/"):
                result = records[path.split("/")[2]]
            elif req.method == "PUT" and path.endswith("/page-style"):
                saves.append((path.split("/")[2], req.post_data_json))
                if fail["on"]:
                    status, result = 500, {"error": "x"}
                else:
                    records[path.split("/")[2]]["pageStyle"] = req.post_data_json["pageStyle"]
                    result = req.post_data_json
            elif req.method == "POST" and path == "/meetings":
                result = {"meetingId": "empty", "title": "새 회의", "createdAt": "2026-10-28T03:00:00Z", "messages": [], "messageCount": 0}
            elif req.method == "DELETE":
                await route.fulfill(status=204)
                return
            elif path.endswith("/title"):
                result = {"title": records[path.split("/")[2]]["title"]}
            elif path.endswith("/summarize"):
                result = {"meetingId": path.split("/")[2], "brief": "견적 요청", "briefMessageCount": 1}
            else:
                result = {"templates": []}
            await route.fulfill(status=status, content_type="application/json", body=json.dumps(result))

        await page.route("**/__ui_api/**", api)
        await page.route("**/p/meeting-2/**", lambda r: r.fulfill(content_type="text/html", body="<html lang=ko><main><h1>x</h1><p>본문</p></main></html>"))
        picker = page.get_by_role("combobox", name="페이지 스타일")
        sent = lambda: page.evaluate("window.__sent.filter(x => x.action === 'generate_page')")  # noqa: E731

        # 새 페이지: 고르면 저장되고, 다시 열어도 남고, 저장 실패는 이전 값으로 돌아간다
        await page.goto(BASE + "/?meeting=meeting-1", wait_until="domcontentloaded")
        await page.get_by_role("tab", name="회의 페이지", exact=True).click()
        await expect(picker).to_have_value("visual")
        await picker.select_option("business")
        # 설명은 줄을 차지하지 않고 도움말로만 보인다
        await expect(page.get_by_text("사업 현황과 전략 판단 중심")).to_have_count(0)
        await expect(page.get_by_title("사업 현황과 전략 판단 중심")).to_be_visible()
        assert saves == [("meeting-1", {"pageStyle": "business"})], saves
        await page.goto(BASE + "/?meeting=meeting-1", wait_until="domcontentloaded")
        await page.get_by_role("tab", name="회의 페이지", exact=True).click()
        await expect(picker).to_have_value("business")
        fail["on"] = True
        await picker.select_option("visual")
        await expect(page.get_by_role("alert").filter(has_text="페이지 스타일을 저장하지 못했습니다")).to_be_visible()
        await expect(picker).to_have_value("business")
        fail["on"] = False
        await page.screenshot(path="/tmp/transmeet-page-style-new.png")
        await page.set_viewport_size({"width": 390, "height": 844})
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await page.screenshot(path="/tmp/transmeet-page-style-mobile.png")
        await page.set_viewport_size({"width": 1280, "height": 900})
        await page.get_by_role("button", name="페이지 만들기", exact=True).click()
        assert [x["pageStyle"] for x in await sent()] == ["business"]

        # 이미 있는 페이지: 다시 만들기 확인창에서 바꾼다
        await page.goto(BASE + "/?meeting=meeting-2", wait_until="domcontentloaded")
        await page.get_by_role("tab", name="회의 페이지", exact=True).click()
        await expect(page.get_by_text("생성 · 비즈니스 미팅")).to_be_visible()
        await expect(picker).to_have_count(0)
        await page.get_by_role("button", name="다시 만들기", exact=True).click()
        await expect(picker).to_have_value("business")
        await picker.select_option("visual")
        await expect(picker).to_be_enabled()
        await page.screenshot(path="/tmp/transmeet-page-style-again.png")
        await page.get_by_role("button", name="다시 만들기", exact=True).click()
        assert [x["pageStyle"] for x in await sent()] == ["visual"]

        # 설정의 기본 스타일: 고르지 않은 회의만 따라가고, 이미 고른 회의는 그대로다
        records["meeting-1"].pop("pageStyle")
        await page.goto(BASE + "/?meeting=meeting-1", wait_until="domcontentloaded")
        await page.get_by_role("tab", name="회의 페이지", exact=True).click()
        await expect(picker).to_have_value("visual")
        await page.get_by_role("button", name="설정", exact=True).first.click()
        group = page.get_by_role("group", name="기본 페이지 스타일")
        await group.get_by_role("button", name="비즈니스 미팅").click()
        await group.scroll_into_view_if_needed()
        await page.screenshot(path="/tmp/transmeet-page-style-setting.png")
        await page.get_by_role("button", name="설정 닫기").click()
        await expect(picker).to_have_value("business")
        await expect(picker.locator("option:checked")).to_have_text("비즈니스 미팅 (기본)")
        await page.reload(wait_until="domcontentloaded")
        await page.goto(BASE + "/?meeting=meeting-1", wait_until="domcontentloaded")
        await page.get_by_role("tab", name="회의 페이지", exact=True).click()
        await expect(picker).to_have_value("business")
        await page.get_by_role("button", name="페이지 만들기", exact=True).click()
        assert [x["pageStyle"] for x in await sent()] == ["business"]
        assert len(saves) == 3, saves  # 기본값을 따르는 것은 회의에 저장하지 않는다
        records["meeting-2"]["pageStyle"] = "visual"
        await page.goto(BASE + "/?meeting=meeting-2", wait_until="domcontentloaded")
        await page.get_by_role("tab", name="회의 페이지", exact=True).click()
        await page.get_by_role("button", name="다시 만들기", exact=True).click()
        await expect(picker).to_have_value("visual")
        assert not errors, errors
        await browser.close()
    print("page styles: passed")


asyncio.run(main())
