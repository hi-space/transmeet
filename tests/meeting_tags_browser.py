"""Tag a meeting and read what was said last time in a real browser. Every API call is intercepted.

Start a dev server as described in meeting_controls_browser.py, then run with TRANSMEET_TEST_URL=<base>.
"""
import asyncio
import json
import os
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.async_api import async_playwright, expect

BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3187").rstrip("/")
ARTIFACTS = Path(os.environ.get("TRANSMEET_TEST_ARTIFACTS", "/tmp/transmeet-tags"))
CORS = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*"}


async def until(read, wanted):
    for _ in range(100):
        if read() == wanted:
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"{read()} != {wanted}")


async def scenario(browser, width, dark):
    context = await browser.new_context(viewport={"width": width, "height": 800})
    theme = json.dumps({"mode": "dark" if dark else "light"})
    await context.add_init_script(
        "delete Navigator.prototype.serviceWorker;"
        f"localStorage.setItem('transmeet-theme', JSON.stringify({theme}));"
    )
    page = await context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    records = {
        id: {"meetingId": id, "title": title, "group": title[1:title.index("]")], "createdAt": created, "messageCount": 1, "messages": []}
        for id, title, created in [
            ("m0", "[새봄물산건설] 킥오프", "2026-11-20T00:00:00Z"),
            ("m1", "[새봄물산건설] 데이터 파이프라인", "2026-12-01T00:00:00Z"),
            ("m2", "[한빛전자]", "2026-12-02T00:00:00Z"),
        ]
    }
    saved, groups, tags, archive = [], [], [], []
    decided = {"m0": "장비 목록을 확정함", "m1": "관로 데이터를 먼저 모으기로 함", "m2": "일정을 유지하기로 함"}

    def entry(id):
        return {"stamp": "v1", "doc": {
            "meetingId": id, "title": records[id]["title"], "group": records[id]["group"], "createdAt": records[id]["createdAt"],
            "overview": "", "topics": [], "evidence": [], "remainingVocabulary": "",
            "vocabularyTruncated": False, 
            "digest": {"topics": [{"name": "현장 데이터 수집", "point": "센서마다 형식이 달라 표준이 먼저 필요하다는 의견"}],
                       "decisions": [decided[id]]},
        }}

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
        elif parts == ["archive"]:
            archive.append(request.url)
            query = parse_qs(urlparse(request.url).query)
            body = ({"stamps": {id: "v1" for id in decided}} if "stamps" in query
                    else {"entries": {id: entry(id) for id in query["ids"][0].split(",")}})
        elif parts[0] == "meetings" and parts[-1] == "tags":
            tags.append(request.post_data_json["tags"])
            body = {"meetingId": parts[1], "tags": tags[-1]}
        elif parts[0] == "meetings" and parts[-1] == "title":
            records[parts[1]]["title"] = request.post_data_json.get("title", records[parts[1]]["title"])
            if "group" in request.post_data_json:
                records[parts[1]]["group"] = request.post_data_json["group"]
            saved.append(request.post_data_json.get("title"))
            groups.append(request.post_data_json.get("group"))
            body = {"meetingId": parts[1], "title": records[parts[1]]["title"]}
        elif parts[0] == "meetings" and len(parts) == 2:
            body = records[parts[1]]
        elif parts[0] == "meetings" and parts[-1] == "messages":
            body = {"messages": []}
        await route.fulfill(status=status, headers=CORS, content_type="application/json", body=json.dumps(body))

    await page.route("**/__ui_api/**", api)
    await page.goto(BASE)
    trigger = page.get_by_role("button", name="태그 편집", exact=True)
    info = page.get_by_role("tab", name="회의 정보", exact=True)
    await expect(info).to_be_visible(timeout=60000)
    workspace_nav = page.get_by_role("tablist", name="회의 화면" if width < 1024 else "회의 도구")
    expected_tabs = ["회의 정보", "메모", "요약", "회의록"]
    if width < 1024:
        expected_tabs.append("대화")
    assert await workspace_nav.get_by_role("tab").locator("span:first-child, svg + span").all_text_contents() == expected_tabs
    assert archive == [], "Opening the recorder must not download the archive"
    await expect(trigger).to_have_count(0)
    if width < 1024:
        labels = page.get_by_role("tablist", name="회의 화면").get_by_role("tab")
        assert await labels.evaluate_all("""els => els.every(el => {
          const label = el.querySelector('span');
          const range = document.createRange();
          range.selectNodeContents(label);
          return range.getClientRects().length === 1 && label.scrollWidth <= label.clientWidth + 1;
        })""")
    await info.click()
    assert await page.locator("html").evaluate("el => el.classList.contains('dark')") == dark
    overview = page.get_by_role("tabpanel", name="회의 정보", exact=True)
    await expect(overview.get_by_role("tablist")).to_have_count(0)
    toolbar = page.get_by_role("group", name="회의록 저장 및 내보내기")
    assert await toolbar.evaluate("el => el === el.parentElement.lastElementChild")
    await expect(trigger).to_be_visible()
    dialog = page.get_by_role("dialog", name="태그 편집")
    options = dialog.get_by_role("option")
    box = page.get_by_role("combobox", name="그룹 이름")
    past = page.get_by_role("region", name="지난 회의")

    # Existing groups, newest first. The keyboard alone is enough.
    await trigger.click()
    await expect(box).to_be_focused()
    await expect(options).to_have_text(["한빛전자", "새봄물산건설"])
    await dialog.evaluate("el => Promise.all(el.getAnimations().map(a => a.finished))")
    bounds = await dialog.bounding_box()
    assert bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= width, bounds
    assert bounds["y"] + bounds["height"] <= 800, bounds
    # Nothing may cover or clip the list.
    assert await options.last.evaluate("""el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }""")
    # Tags are saved in order, on top of each other.
    for topic in ("내부", "예산", "챗봇"):
        await dialog.get_by_label("태그 추가").fill(topic)
        await dialog.get_by_label("태그 추가").press("Enter")
    await dialog.get_by_role("button", name="예산 태그 빼기").click()
    await dialog.get_by_role("button", name="챗봇 태그 고치기").click()
    await dialog.get_by_label("태그 이름").fill("상담 챗봇")
    await dialog.get_by_label("태그 이름").press("Enter")
    await until(lambda: tags[-1] if tags else None, {"topics": ["내부", "상담 챗봇"]})
    await page.screenshot(path=str(ARTIFACTS / f"tags-{width}.png"))

    # A one-letter typo offers the existing name first. The past section then shows that group.
    await box.fill("새봄물상건설")
    await expect(options).to_have_text(["새봄물산건설", "‘새봄물상건설’ 새로 추가"])
    await box.press("Enter")
    await expect(past).to_be_visible()
    await expect(past.get_by_text("관로 데이터를 먼저 모으기로 함")).to_be_visible()
    await expect(past.get_by_text("장비 목록을 확정함")).to_be_hidden()
    # The title stays as it was. The list and the heading show the group beside it.
    assert saved == [None] and groups == ["새봄물산건설"], (saved, groups)
    await expect(page.get_by_role("button", name="2026. 12. 24. 오전 9:05:06 제목 편집")).to_be_visible()
    # A phone keeps the heading for the title; the group is in the panel below.
    await expect(page.locator(".meeting-heading").get_by_text("새봄물산건설", exact=True)).to_be_visible(visible=width >= 640)
    if width >= 1024:
        rows = page.get_by_role("complementary", name="회의 목록").locator(".meeting-list-item")
        await expect(rows.filter(has_text="킥오프")).to_contain_text("그룹 새봄물산건설")
        await expect(rows.filter(has_text="킥오프")).not_to_contain_text("[새봄물산건설]")
    bounds = await past.bounding_box()
    assert bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= width, bounds
    await page.screenshot(path=str(ARTIFACTS / f"past-{width}.png"))
    await past.get_by_role("button", name="자세히").click()
    history = page.get_by_role("dialog", name="지난 회의")
    await history.get_by_text("킥오프", exact=True).click()
    await expect(history.get_by_text("장비 목록을 확정함")).to_be_visible()
    await expect(history.get_by_role("link", name="회의 요약 열기").first).to_have_attribute("target", "_blank")
    await history.get_by_role("button", name="닫기").click()

    # Escape changes nothing. A new name is added, then removal leaves the title alone too.
    await trigger.click()
    await box.press("Escape")
    await expect(dialog).to_have_count(0)
    await trigger.click()
    await box.fill("푸른로봇")
    await options.last.click()
    await expect(past).to_contain_text("같은 그룹의 지난 회의가 없어요.")
    await trigger.click()
    await dialog.get_by_role("button", name="그룹 지우기").click()
    await until(lambda: len(saved), 3)
    assert saved[1:] == [None, None], saved
    assert groups == ["새봄물산건설", "푸른로봇", ""], groups
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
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
            await scenario(browser, 320, False)
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
