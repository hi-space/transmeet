"""Pick a customer for a meeting in a real browser. Every API call is intercepted.

Start a dev server as described in meeting_controls_browser.py, then run with TRANSMEET_TEST_URL=<base>.
"""
import asyncio
import json
import os
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright, expect

BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3187").rstrip("/")
ARTIFACTS = Path(os.environ.get("TRANSMEET_TEST_ARTIFACTS", "/tmp/transmeet-customers"))
CORS = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*"}


async def scenario(browser, width, dark):
    context = await browser.new_context(viewport={"width": width, "height": 800})
    settings = json.dumps({"theme": "dark" if dark else "light"})
    await context.add_init_script(
        "delete Navigator.prototype.serviceWorker;"
        f"localStorage.setItem('transmeet-settings', JSON.stringify({settings}));"
    )
    page = await context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    records = {
        id: {"meetingId": id, "title": title, "createdAt": created, "messageCount": 1, "messages": []}
        for id, title, created in [
            ("m1", "[새봄물산건설] 데이터 파이프라인", "2026-12-01T00:00:00Z"),
            ("m2", "[한빛전자]", "2026-12-02T00:00:00Z"),
        ]
    }
    saved = []

    async def api(route):
        request = route.request
        parts = urlparse(request.url).path.split("/__ui_api")[1].strip("/").split("/")
        status, body = 200, {}
        if request.method == "OPTIONS":
            await route.fulfill(status=204, headers=CORS)
            return
        if parts == ["meetings"] and request.method == "POST":
            records["new"] = {"meetingId": "new", "title": "2026. 12. 24. 오전 9:05:06",
                              "createdAt": "2026-12-24T00:05:06Z", "messageCount": 0, "messages": []}
            status, body = 201, records["new"]
        elif parts == ["meetings"]:
            body = list(records.values())
        elif parts[0] == "meetings" and parts[-1] == "title":
            records[parts[1]]["title"] = request.post_data_json["title"]
            saved.append(records[parts[1]]["title"])
            body = {"meetingId": parts[1], "title": saved[-1]}
        elif parts[0] == "meetings" and len(parts) == 2:
            body = records[parts[1]]
        elif parts[0] == "meetings" and parts[-1] == "messages":
            body = {"messages": []}
        await route.fulfill(status=status, headers=CORS, content_type="application/json", body=json.dumps(body))

    await page.route("**/__ui_api/**", api)
    await page.goto(BASE)
    trigger = page.get_by_role("button", name="고객 선택", exact=True)
    await expect(trigger).to_be_visible(timeout=60000)
    options = page.get_by_role("dialog", name="고객 선택").get_by_role("option")
    box = page.get_by_role("combobox", name="고객 이름")

    # Existing customers, newest first. The keyboard alone is enough.
    await trigger.click()
    await expect(box).to_be_focused()
    await expect(options).to_have_text(["한빛전자", "새봄물산건설"])
    dialog = page.get_by_role("dialog", name="고객 선택")
    bounds = await dialog.bounding_box()
    assert bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= width, bounds
    # Nothing may cover or clip the list.
    assert await options.last.evaluate("""el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }""")
    await page.screenshot(path=str(ARTIFACTS / f"open-{width}.png"))

    # A one-letter typo offers the existing name first.
    await box.fill("새봄물상건설")
    await expect(options).to_have_text(["새봄물산건설", "‘새봄물상건설’ 새로 추가"])
    await box.press("Enter")
    change = page.get_by_role("button", name="고객 바꾸기: 새봄물산건설")
    await expect(change).to_be_focused()
    assert saved == ["[새봄물산건설]"], saved
    await page.screenshot(path=str(ARTIFACTS / f"chosen-{width}.png"))

    # Escape changes nothing. A new name is added, then removal restores the automatic title.
    await change.click()
    await box.press("Escape")
    await expect(dialog).to_have_count(0)
    await change.click()
    await box.fill("푸른로봇")
    await options.last.click()
    await page.get_by_role("button", name="고객 바꾸기: 푸른로봇").click()
    await page.get_by_role("button", name="고객 지우기").click()
    await expect(trigger).to_be_visible()
    assert saved[1:] == ["[푸른로봇]", "2026. 12. 24. 오전 9:05:06"], saved
    assert not errors, errors
    print(json.dumps({"width": width, "passed": True}), flush=True)
    await context.close()


async def main():
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            await scenario(browser, 1280, False)
            await scenario(browser, 375, True)
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
