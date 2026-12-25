"""Exercise summary choices against a local dev server with mocked API/WebSocket traffic.

Run with NEXT_PUBLIC_API_ENDPOINT=<base>/__ui_api and
NEXT_PUBLIC_WS_ENDPOINT=ws://<host>/__ui_ws, then:
TRANSMEET_TEST_URL=http://127.0.0.1:3186 python tests/summary_styles_browser.py
"""
import asyncio
import json
import os
from urllib.parse import parse_qs, urlparse

from playwright.async_api import async_playwright, expect

BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3186").rstrip("/")

SOCKET = """
window.__summaryRequests = [];
window.__testSockets = [];
window.__finishSummaries = true;
const NativeWebSocket = window.WebSocket;
class TestSocket {
  static OPEN = 1; static CLOSED = 3; static CONNECTING = 0;
  readyState = 0;
  constructor(url, protocols) {
    if (!url.includes('/__ui_ws')) return new NativeWebSocket(url, protocols);
    window.__testSockets.push(this);
    setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0);
  }
  send(raw) {
    const data = JSON.parse(raw);
    window.__summaryRequests.push(data);
    if (data.action === 'summarize' && window.__finishSummaries) {
      setTimeout(() => this.finish(data), 30);
    }
  }
  finish(data) {
    const label = data.summaryStyle === 'custom' ? {summaryLabel: '주간 회의'} : {};
    this.emit({type: 'summary_stream', phase: 'delta', meetingId: data.meetingId,
      summaryStyle: data.summaryStyle, ...label, text: '## 새 요약\\n선택한 방식의 결과'});
    this.emit({type: 'summary_stream', phase: 'done', meetingId: data.meetingId,
      summaryStyle: data.summaryStyle, ...label, summary: '## 새 요약\\n선택한 방식의 결과'});
  }
  close() { this.readyState = 3; this.onclose?.({code: 1000}); }
  emit(data) { this.onmessage?.({data: JSON.stringify(data)}); }
}
window.WebSocket = TestSocket;
"""


async def scenario(browser, name, *, auto_count=0, initial_style=None):
    context = await browser.new_context(
        viewport={"width": 1280, "height": 900}, service_workers="block",
    )
    # Keep production PWA registration out of these mocked API tests. Merely
    # blocking registration leaves Workbox with an undefined registration.
    await context.add_init_script("delete Navigator.prototype.serviceWorker")
    await context.add_init_script(SOCKET)
    await context.add_init_script(
        "localStorage.setItem('transmeet-settings', JSON.stringify("
        + json.dumps({"autoSummarizeMessageCount": auto_count, "ttsAutoPlay": False,
                      "audioSource": "mic", "sttProvider": "transcribe"})
        + "))"
    )
    page = await context.new_page()
    errors, rest_summaries, saves = [], [], []
    fail_save = False
    schedule_read_fails = name == "schedule"
    search_gate, select_gate, picker_gate = asyncio.Event(), asyncio.Event(), asyncio.Event()
    if name != "schedule":
        search_gate.set()
        select_gate.set()
        picker_gate.set()
    details_gate = asyncio.Event()
    if name != "loading":
        details_gate.set()
    page.on("pageerror", lambda error: errors.append(error.stack))
    records = {}
    for index in (1, 2):
        records[f"meeting-{index}"] = {
            "meetingId": f"meeting-{index}", "title": f"요약 테스트 회의 {index}",
            "createdAt": f"2026-10-28T0{index}:00:00Z", "messageCount": 2,
            "summary": f"## 기존 상세 요약 {index}\n기존 내용을 유지합니다.",
            "messages": [{
                "id": f"saved-{i}", "speaker": f"speaker{i}",
                "originalText": f"데이터 팀의 검증 일정 논의 {i}", "translatedText": "",
                "timestamp": f"2026-10-28T00:0{i}:00Z",
            } for i in (1, 2)],
        }
    if name == "schedule":
        records["meeting-1"]["summary"] += "\n\n" + "\n\n".join(f"긴 회의록 {i}" for i in range(90))
    if name == "recording_schedule":
        records["meeting-1"].update(summary="", messages=[], messageCount=0)
    if initial_style:
        records["meeting-1"]["summaryStyle"] = initial_style
    templates = []
    if name == "custom":
        templates.append({"templateId": "tpl-1", "name": "주간 회의", "kind": "instruction",
                          "body": "섹션은 이슈 / 원인 / 조치", "createdAt": "2026-10-28T00:00:00Z",
                          "updatedAt": "2026-10-28T02:00:00Z"})
        # 사본이 양식보다 오래됐다 → "최신 내용 적용" 링크
        records["meeting-1"].update(summaryStyle="custom", summaryCustom={
            "templateId": "tpl-1", "name": "주간 회의", "kind": "instruction",
            "body": "예전 본문", "templateUpdatedAt": "2026-10-28T01:00:00Z"})
        # 양식이 이미 지워진 회의
        records["meeting-2"].update(summaryStyle="custom", summaryCustom={
            "templateId": "tpl-gone", "name": "옛 양식", "kind": "instruction",
            "body": "옛 본문", "templateUpdatedAt": "2026-10-28T01:00:00Z"})

    schedule = {"id": "notion-1", "title": "고객 킥오프", "startsAt": "2026-10-28T01:00:00Z",
                "invitees": ["박서연"], "purpose": "일정 협의", "url": "https://www.notion.so/abc"}
    schedule_state = {"connected": name in ("schedule", "recording_schedule"), "candidates": [schedule]}
    if name == "schedule":
        schedule_state["revision"] = "r1"

    second_invite = {**schedule, "id": "notion-2", "title": "제품 리뷰", "url": "https://www.notion.so/def"}
    second_state = {"connected": True, "candidates": [second_invite], "revision": "b1"}
    stall_schedule = name == "schedule_timeout"
    stalled_read, release_read = asyncio.Event(), asyncio.Event()
    if stall_schedule:
        second_state["selected"] = second_invite
    if name == "switch_schedule":
        schedule_state.update(connected=True, revision="a1")

    async def route_api(route):
        request = route.request
        path = urlparse(request.url).path.removeprefix("/__ui_api")
        status = 200
        if path == "/archive":
            query = parse_qs(urlparse(request.url).query)
            if "stamps" in query:
                result = {"stamps": {key: "v1" for key in records}}
            else:
                result = {"entries": {key: {"stamp": "v1", "doc": {
                    "meetingId": key, "title": records[key]["title"], "createdAt": records[key]["createdAt"],
                    "topics": [{"key": "budget", "label": "검증 예산"}], "overview": "",
                    "evidence": [], "remainingVocabulary": "", "vocabularyTruncated": False,
                }} for key in query["ids"][0].split(",")}}
        elif path == "/me/notion/pages":
            await picker_gate.wait()
            result = {"items": [{"id": schedule["id"], "kind": "page", "title": schedule["title"], "url": schedule["url"]}]}
        elif path.endswith("/notion/schedule"):
            second = name in ("switch_schedule", "schedule_timeout") and path.startswith("/meetings/meeting-2/")
            state, invite = (second_state, second_invite) if second else (schedule_state, schedule)
            if second and request.method == "GET" and stall_schedule:
                stalled_read.set()
                await release_read.wait()
                await route.abort()
                return
            if request.method == "GET" and schedule_read_fails:
                await route.fulfill(status=503, content_type="application/json", body='{"error":"Unavailable"}')
                return
            if request.method == "POST":
                await search_gate.wait()
                body = request.post_data_json
                assert body["findPast"] and body["timeZone"]
                assert body.get("firstSpeechAt") == "2026-10-28T00:01:00Z", body
                assert body["previewOnly"] and "scheduleExcerpt" not in body
                result = {"connected": True, "candidates": [invite], "timeBasis": "speech"}
                await route.fulfill(status=200, content_type="application/json", body=json.dumps(result))
                return
            if request.method == "PUT":
                await select_gate.wait()
                body = request.post_data_json
                assert body["revision"] == state["revision"]
                if "id" in body and body["id"] is None:
                    state.pop("selected", None)
                    state.pop("meetingTitle", None)
                else:
                    assert body.get("url") == invite["url"]
                    assert body.get("entryId", invite["id"]) == invite["id"]
                    state["selected"] = invite
                    state["meetingTitle"] = invite["title"]
                    records[path.split("/")[2]]["title"] = invite["title"]
                state["revision"] += "x"
            result = state
        elif request.method == "GET" and path == "/meetings":
            result = [{k: m[k] for k in ("meetingId", "title", "createdAt", "messageCount")} for m in records.values()]
        elif request.method == "GET" and path.startswith("/meetings/"):
            await details_gate.wait()
            result = records[path.split("/")[2]]
        elif request.method == "POST" and path == "/meetings":
            result = {"meetingId": "empty", "title": "새 회의", "createdAt": "2026-10-28T03:00:00Z",
                      "messages": [], "messageCount": 0}
        elif request.method == "GET" and path == "/me/summary-templates":
            result = {"templates": templates}
        elif request.method == "PUT" and path.endswith("/summary-style"):
            body = request.post_data_json
            saves.append(body)
            if fail_save:
                status, result = 500, {"error": "Save unavailable"}
            else:
                meeting_id = path.split("/")[2]
                records[meeting_id]["summaryStyle"] = body["summaryStyle"]
                result = {"meetingId": meeting_id, **body}
                if body["summaryStyle"] == "custom":
                    t = next(t for t in templates if t["templateId"] == body["templateId"])
                    snap = {k: t[k] for k in ("templateId", "name", "kind", "body")}
                    snap["templateUpdatedAt"] = t["updatedAt"]
                    records[meeting_id]["summaryCustom"] = snap
                    result = {"meetingId": meeting_id, "summaryStyle": "custom", "summaryCustom": snap}
        elif request.method == "POST" and path.endswith("/summarize"):
            body = request.post_data_json
            rest_summaries.append(body)
            assert body.get("mode") != "brief"
            result = {"meetingId": path.split("/")[2], "summary": "## REST 요약\n선택한 방식의 결과",
                      "summaryGeneratedStyle": body["summaryStyle"]}
        elif request.method == "DELETE":
            await route.fulfill(status=204)
            return
        else:
            raise AssertionError(f"Unexpected API: {request.method} {path}")
        await route.fulfill(status=status, content_type="application/json", body=json.dumps(result))

    await context.route("**/__ui_api/**", route_api)
    await page.goto(BASE + "/?meeting=meeting-1", wait_until="domcontentloaded")
    selector = page.get_by_role("combobox", name="요약 방식")
    generated = page.get_by_label("생성된 요약 방식", exact=True)
    if name == "loading":
        await page.wait_for_function("window.__testSockets.some(s => s.readyState === 1)")
        await page.get_by_role("button", name="녹음 작업 더보기", exact=True).click()
        try:
            await expect(page.get_by_role("button", name="회의 종료", exact=True)).to_be_disabled()
        finally:
            details_gate.set()
        await expect(selector).to_have_value("report")
        assert not await page.evaluate("window.__summaryRequests.some(r => r.action === 'endMeeting')")
        print(json.dumps({"scenario": name, "passed": True}))
        await context.close()
        return
    try:
        await expect(selector).to_have_value("custom:tpl-1" if name == "custom" else initial_style or "detailed")
    except Exception:
        print(json.dumps({"initErrors": errors, "body": await page.locator("body").inner_text()}, ensure_ascii=False))
        await page.screenshot(path="/tmp/transmeet-summary-styles-init-failure.png", full_page=True)
        raise
    if name != "recording_schedule":
        await expect(generated).to_contain_text("자세하게")
    await page.wait_for_function("window.__testSockets.some(s => s.readyState === 1)")

    async def summary_requests():
        return await page.evaluate("window.__summaryRequests.filter(r => r.action === 'summarize')")

    try:
        if name == "recording_schedule":
            await page.get_by_role("button", name="녹음 시작", exact=True).click()
            await page.wait_for_function("window.__summaryRequests.some(r => r.action === 'startRecording' && r.timeZone && Date.parse(r.recordingStartedAt))")
            header = page.get_by_label("녹음 중인 회의 일정")
            async def event(data):
                await page.evaluate("data => window.__testSockets.findLast(s => s.readyState === 1).emit(data)",
                                    {"meetingId": "meeting-1", **data})
            await event({"type": "schedule_lookup", "status": "searching"})
            await expect(header).to_contain_text("일정을 찾는 중")
            await expect(header.get_by_role("progressbar")).to_be_visible()
            await event({"type": "schedule_lookup", "status": "error"})
            await expect(header).to_contain_text("조회를 완료하지 못했어요")
            await expect(header.get_by_role("progressbar")).to_have_count(0)
            await expect(page.get_by_role("tabpanel", name="요약")).to_be_visible()
            await header.get_by_role("button").click()
            panel = page.get_by_role("region", name="Notion 회의 일정")
            await panel.get_by_role("button", name="다시 찾기").click()
            assert await page.evaluate("window.__summaryRequests.some(r => r.action === 'retryRecordingSchedule' && r.meetingId === 'meeting-1')")
            await event({"type": "schedule_updated", "schedule": {"connected": True, "candidates": [], "revision": "r0"}})
            await expect(header).to_contain_text("이 시간에 맞는 일정을 찾지 못했어요")
            schedule_state.update(revision="r1")
            await event({"type": "schedule_updated", "schedule": schedule_state})
            await panel.get_by_role("button", name="일정 찾기", exact=True).click()
            detail = page.get_by_role("dialog", name="Notion 일정 상세")
            await expect(detail.get_by_role("button", name="고객 킥오프", exact=False)).to_be_visible()
            await detail.get_by_role("button", name="닫기").click()
            await page.get_by_role("tab", name="메모", exact=True).click()
            schedule_state.update(revision="r2", selected=schedule, meetingTitle=schedule["title"])
            await event({"type": "schedule_updated", "schedule": schedule_state})
            await expect(page.get_by_role("button", name="고객 킥오프 제목 편집")).to_be_visible()
            await expect(header.get_by_role("button")).to_contain_text("고객 킥오프")
            await expect(page.get_by_role("tabpanel", name="메모")).to_be_visible()
            await expect(header.get_by_text("박서연")).to_have_count(0)
            await header.get_by_role("button").click()
            await expect(panel.get_by_role("link", name="연결된 일정 · 고객 킥오프")).to_be_visible()
            await expect(panel.locator("dt").filter(has_text="참석 예정자").locator("+ dd")).to_have_text("박서연")
            await expect(panel.locator("dt").filter(has_text="초대 목적").locator("+ dd")).to_have_text("일정 협의")
            await expect(panel).to_contain_text("일정 시간")
            # Long invitations stay compact in the overview and can be read in full in the dialog.
            long_invite = {**schedule, "purpose": "\n".join(f"초대 안건 {i}" for i in range(80))}
            await event({"type": "schedule_updated", "schedule": {**schedule_state, "selected": long_invite}})
            for width in (390, 1280):
                await page.set_viewport_size({"width": width, "height": 820})
                info = page.get_by_role("tabpanel", name="회의 정보", exact=True)
                await expect(info.get_by_role("tablist")).to_have_count(0)
                purpose = panel.locator("dt").filter(has_text="초대 목적").locator("+ dd")
                await expect(purpose).to_contain_text("초대 안건 79")
                assert await purpose.evaluate("el => el.scrollHeight > el.clientHeight")
                save = info.get_by_role("button", name="Notion에 저장", exact=True)
                export_file = info.get_by_role("button", name="회의록 내보내기", exact=True)
                await panel.get_by_role("button", name="상세", exact=True).click()
                full = detail.locator("dt").filter(has_text="초대 목적").locator("+ dd")
                assert await full.evaluate("el => el.scrollHeight <= el.clientHeight + 1")
                await detail.get_by_role("button", name="닫기").click()
                related = info.get_by_role("region", name="관련 회의", exact=True)
                await save.evaluate("el => { const body = el.closest('.overflow-y-auto'); body.scrollTop = body.scrollHeight }")
                related_box = await related.bounding_box()
                assert (await save.bounding_box())["y"] >= related_box["y"] + related_box["height"]
                for action in (save, export_file):
                    await expect(action).to_be_in_viewport(ratio=1)
                    await action.click(trial=True)
                await header.get_by_role("button").click()
                await expect(panel).to_be_in_viewport()
            assert not await summary_requests()
        elif name == "schedule_timeout":
            await page.clock.install()
            await page.get_by_role("navigation", name="회의 기록").get_by_text(records["meeting-2"]["title"], exact=True).click()
            await page.get_by_role("tab", name="회의 정보", exact=True).click()
            panel = page.get_by_role("region", name="Notion 회의 일정")
            await asyncio.wait_for(stalled_read.wait(), timeout=5)
            await expect(panel).to_contain_text("이 회의의 Notion 일정 확인 중")
            await page.clock.fast_forward(16_000)
            await expect(panel).to_contain_text("일정 조회를 완료하지 못했어요")
            stall_schedule = False
            release_read.set()
            await panel.get_by_role("button", name="다시 찾기", exact=True).click()
            await expect(panel.get_by_role("link", name="연결된 일정 · 제품 리뷰")).to_be_visible()
        elif name == "switch_schedule":
            await page.evaluate("window.__finishSummaries = false")
            info = page.get_by_role("tab", name="회의 정보", exact=True)
            panel = page.get_by_role("region", name="Notion 회의 일정")
            dialog = page.get_by_role("dialog", name="Notion 일정 상세")
            for index, invite in enumerate((schedule, second_invite), start=1):
                if index == 2:
                    await page.set_viewport_size({"width": 390, "height": 820})
                    await page.get_by_role("button", name="회의 목록 열기").click()
                    await page.get_by_role("navigation", name="회의 기록").get_by_text(records["meeting-2"]["title"], exact=True).click()
                    await expect(info).to_have_attribute("aria-selected", "true")
                else:
                    await info.click()
                await expect(panel).to_contain_text("연결된 일정이 없어요")
                await panel.get_by_role("button", name="일정 찾기", exact=True).click()
                await dialog.get_by_role("button", name=invite["title"], exact=False).click()
                await expect(dialog.get_by_role("link", name="연결된 일정 · " + invite["title"])).to_be_visible()
                await page.wait_for_function("id => window.__summaryRequests.some(x => x.action === 'summarize' && x.meetingId === id)", arg=f"meeting-{index}")
                if index == 1:
                    await dialog.get_by_role("button", name="닫기").click()
            unlink = dialog.get_by_role("button", name="일정 연결 해제")
            for index in (1, 2):
                await page.evaluate("""id => window.__testSockets.findLast(s => s.readyState === 1)
                    .finish(window.__summaryRequests.find(r => r.action === 'summarize' && r.meetingId === id))""", f"meeting-{index}")
                if index == 1:
                    await expect(unlink).to_be_disabled()
                else:
                    await expect(unlink).to_be_enabled()
            await dialog.get_by_role("button", name="닫기").click()
            await page.set_viewport_size({"width": 1280, "height": 900})
            await page.get_by_role("navigation", name="회의 기록").get_by_text(records["meeting-1"]["title"], exact=True).click()
            await info.click()
            await expect(panel.get_by_role("link", name="연결된 일정 · 고객 킥오프")).to_be_visible()

            # If a socket missed completion, the saved generation unlocks that room on return.
            await panel.get_by_role("button", name="상세", exact=True).click()
            await unlink.click()
            await page.wait_for_function("window.__summaryRequests.filter(x => x.action === 'summarize' && x.meetingId === 'meeting-1').length === 2")
            await dialog.get_by_role("button", name="닫기").click()
            nav = page.get_by_role("navigation", name="회의 기록")
            await nav.get_by_text(records["meeting-2"]["title"], exact=True).click()
            records["meeting-1"].update(summary="저장된 새 요약", summaryGeneration="2026-12-25T01:02:03.000Z-a")
            await nav.get_by_text(records["meeting-1"]["title"], exact=True).click()
            await info.click()
            await panel.get_by_role("button", name="일정 찾기", exact=True).click()
            await expect(dialog.get_by_role("button", name="고객 킥오프", exact=False)).to_be_enabled()
        elif name == "schedule":
            panel = page.get_by_role("region", name="Notion 회의 일정")
            footer = page.get_by_role("button", name="관련 회의 보기")
            for width in (390, 1280):
                await page.set_viewport_size({"width": width, "height": 820})
                if width == 390:
                    await page.get_by_role("tab", name="요약", exact=True).locator("visible=true").click()
                await expect(footer).to_be_visible()
                scroll = page.locator(".summary-scroll")
                await scroll.evaluate("el => el.scrollTop = 0")
                before = await footer.bounding_box()
                await scroll.evaluate("el => el.scrollTop = el.scrollHeight")
                assert await scroll.evaluate("el => el.scrollTop > 0")
                after = await footer.bounding_box()
                assert abs(before["y"] - after["y"]) < 2
                await footer.click()
                related = page.get_by_role("region", name="관련 회의", exact=True)
                await expect(related).to_be_focused()
                link = related.get_by_role("link", name=records["meeting-2"]["title"])
                if width == 390:
                    async with page.expect_popup() as opened:
                        await link.click()
                    linked = await opened.value
                    await expect(linked.locator(".meeting-title")).to_have_text(records["meeting-2"]["title"])
                    await expect(linked.get_by_role("tab", name="회의 정보", exact=True)).to_have_attribute("aria-selected", "true")
                    await linked.close()
                else:
                    await expect(link).to_have_attribute("href", "/?meeting=meeting-2&from=archive")
                await expect(related).to_contain_text("함께 다룬 주제 · 검증 예산")
                await expect(page.get_by_role("tab", name="회의 정보", exact=True)).to_have_attribute("aria-selected", "true")
                await page.get_by_role("tab", name="요약", exact=True).click()
            await page.get_by_role("tab", name="회의 정보", exact=True).click()
            await expect(panel).to_contain_text("일정 조회를 완료하지 못했어요")
            schedule_read_fails = False
            await panel.get_by_role("button", name="다시 찾기", exact=True).click()
            await expect(panel).to_contain_text("연결된 일정이 없어요")
            await panel.get_by_role("button", name="일정 찾기", exact=True).click()
            detail = page.get_by_role("dialog", name="Notion 일정 상세")
            bar = detail.get_by_role("progressbar")
            await expect(bar).to_be_visible()
            assert await bar.get_attribute("aria-valuenow") is None
            search_gate.set()
            await expect(detail).to_contain_text("첫 발언 시각 기준")
            await expect(bar).to_have_count(0)
            await detail.get_by_role("button", name="닫기").click()
            await panel.get_by_role("button", name="일정 찾기", exact=True).click()
            await expect(detail).to_contain_text("첫 발언 시각 기준")
            await detail.get_by_role("button", name="고객 킥오프", exact=False).click()
            await expect(detail.get_by_role("progressbar", name="선택한 Notion 페이지에서 일정 정보를 읽고 연결하는 중…")).to_be_visible()
            await detail.get_by_role("button", name="닫기").click()
            await expect(panel.get_by_role("progressbar", name="선택한 Notion 페이지에서 일정 정보를 읽고 연결하는 중…")).to_be_visible()
            select_gate.set()
            await expect(panel.get_by_role("link", name="연결된 일정 · 고객 킥오프")).to_be_visible()
            await expect(page.get_by_role("button", name="고객 킥오프 제목 편집")).to_be_visible()
            await expect(panel.get_by_role("progressbar")).to_have_count(0)
            await panel.get_by_role("button", name="상세", exact=True).click()
            await expect(detail.get_by_role("link", name="연결된 일정 · 고객 킥오프")).to_be_visible()
            await page.wait_for_function("window.__summaryRequests.some(x => x.action === 'summarize')")
            await detail.get_by_role("button", name="일정 연결 해제", exact=True).click()
            await expect(detail.get_by_role("button", name="녹음 시각으로 일정 찾기", exact=True)).to_be_visible()
            await page.wait_for_function("window.__summaryRequests.filter(x=>x.action === 'summarize').length === 2")
            await detail.get_by_role("button", name="녹음 시각으로 일정 찾기", exact=True).click()
            await detail.get_by_role("button", name="페이지 제목·링크로 찾기").click()
            await expect(detail.get_by_role("progressbar", name="Notion 페이지 목록을 불러오는 중…")).to_be_visible()
            picker_gate.set()
            await detail.get_by_label("Notion 페이지 검색").fill("킥오프")
            await detail.get_by_role("list", name="Notion 페이지").get_by_role("button", name="고객 킥오프", exact=True).click()
            await expect(detail.get_by_role("link", name="연결된 일정 · 고객 킥오프")).to_be_visible()
            await detail.get_by_role("button", name="닫기").click()
            await expect(panel.get_by_role("link", name="연결된 일정 · 고객 킥오프")).to_be_visible()
        elif name == "choices":
            assert await selector.locator(":scope > option").count() == 4
            assert not await summary_requests()
            await selector.select_option("report")
            await expect(selector).to_be_enabled()
            await expect(selector).to_have_value("report")
            await expect(generated).to_contain_text("자세하게")
            assert not await summary_requests() and not rest_summaries

            # Reopening the same meeting restores the server-side selection.
            await page.goto(BASE + "/?meeting=meeting-1", wait_until="domcontentloaded")
            await expect(selector).to_have_value("report")
            fail_save = True
            await selector.select_option("detailed")
            await expect(page.get_by_role("alert").filter(has_text="요약 방식을 저장하지 못했습니다")).to_be_visible()
            await expect(selector).to_have_value("report")
            await expect(generated).to_contain_text("자세하게")
            fail_save = False
            await page.get_by_role("button", name="요약 재생성", exact=True).click()
            await expect(generated).to_contain_text("공유·보고용")
            requests = await summary_requests()
            assert requests[-1]["summaryStyle"] == "report"
            assert len(requests[-1]["messages"]) == 2
            assert requests[-1]["messages"][0]["original"] == "데이터 팀의 검증 일정 논의 1"

            # A late event for another meeting must not change the current content.
            await page.get_by_role("navigation", name="회의 기록").get_by_text("요약 테스트 회의 2", exact=True).click()
            await expect(selector).to_have_value("detailed")
            await page.evaluate("""() => window.__testSockets.findLast(s => s.readyState === 1).emit({
              type: 'summary_stream', phase: 'done', meetingId: 'meeting-1',
              summaryStyle: 'report', summary: '다른 회의의 지연 결과'
            })""")
            await expect(page.get_by_text("기존 상세 요약 2", exact=True)).to_be_visible()
            await expect(generated).to_contain_text("자세하게")
            await expect(page.get_by_text("다른 회의의 지연 결과", exact=True)).to_have_count(0)

            await page.set_viewport_size({"width": 390, "height": 844})
            await page.get_by_role("tab", name="요약", exact=True).click()
            await expect(selector).to_be_visible()
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            await page.screenshot(path="/tmp/transmeet-summary-styles-mobile.png", full_page=True)
            await page.set_viewport_size({"width": 1280, "height": 900})
            await page.screenshot(path="/tmp/transmeet-summary-styles-desktop.png", full_page=True)

        elif name == "automatic":
            await selector.select_option("report")
            await expect(selector).to_be_enabled()
            assert not await summary_requests()
            await page.evaluate("""() => {
              const socket = window.__testSockets.findLast(s => s.readyState === 1);
              for (let i = 0; i < 2; i++) socket.emit({
                type: 'subtitle', speaker: 'speaker' + (i + 1),
                originalText: '추가 검증 결과 ' + i, translatedText: '',
                timestamp: '2026-10-28T01:0' + i + ':00Z'
              });
            }""")
            await expect(generated).to_contain_text("공유·보고용")
            requests = await summary_requests()
            assert len(requests) == 1 and requests[0]["summaryStyle"] == "report"

        elif name == "end":
            await page.get_by_role("button", name="녹음 작업 더보기", exact=True).click()
            await page.get_by_role("button", name="회의 종료", exact=True).click()
            await page.wait_for_function("window.__summaryRequests.some(r => r.action === 'endMeeting')")
            request = await page.evaluate("window.__summaryRequests.find(r => r.action === 'endMeeting')")
            assert request["summaryStyle"] == "report"
            await expect(selector).to_be_disabled()
            await page.evaluate("""request => {
              const socket = window.__testSockets.findLast(s => s.readyState === 1);
              socket.finish(request);
              socket.emit({type: 'meeting_end', meetingId: request.meetingId, phase: 'done'});
            }""", request)
            await expect(generated).to_contain_text("공유·보고용")
            await expect(selector).to_be_enabled()

        elif name == "custom":
            group = selector.locator('optgroup[label="내 양식"]')
            await expect(group.locator('option[value^="custom:"]')).to_have_count(1)
            await expect(selector).to_have_value("custom:tpl-1")
            # 사본이 오래됐다 → 링크 한 번으로 최신 사본
            refresh = page.get_by_role("button", name="최신 내용 적용")
            await expect(page.get_by_text("양식이 수정됐습니다")).to_be_visible()
            await refresh.click()
            await expect(refresh).to_have_count(0)
            assert saves[-1] == {"summaryStyle": "custom", "templateId": "tpl-1"}, saves
            # 기본 방식 → 다시 내 양식
            await selector.select_option("report")
            await expect(selector).to_have_value("report")
            await selector.select_option("custom:tpl-1")
            await expect(selector).to_have_value("custom:tpl-1")
            assert saves[-1] == {"summaryStyle": "custom", "templateId": "tpl-1"}, saves
            # 생성하면 양식 이름이 표시줄에
            await page.get_by_role("button", name="요약 재생성", exact=True).click()
            await expect(generated).to_contain_text("주간 회의")
            requests = await summary_requests()
            assert requests[-1]["summaryStyle"] == "custom"
            assert "섹션은 이슈" not in json.dumps(requests[-1], ensure_ascii=False)
            # 내 양식 관리로 열면 설정의 해당 항목에 포커스가 놓인다
            await selector.select_option("__manage__")
            await expect(selector).to_have_value("custom:tpl-1")
            dialog = page.get_by_role("dialog")
            await expect(dialog.get_by_role("tab", name="요약·회의록")).to_have_attribute("aria-selected", "true")
            await expect(dialog.get_by_role("region", name="내 양식")).to_be_focused()
            await expect(dialog.get_by_text("내 양식", exact=True)).to_be_in_viewport()
            await expect(dialog.get_by_text("주간 회의")).to_be_visible()
            await dialog.get_by_role("button", name="새 양식").click()
            await expect(dialog.get_by_text("메일에서는 제목·불릿·표·문단만 그대로 보입니다")).to_be_visible()
            body = dialog.get_by_role("textbox", name="양식 내용")
            await expect(dialog.get_by_text("0 / 6000")).to_be_visible()
            await dialog.get_by_role("button", name="기존 회의록 붙여넣기").click()
            await expect(dialog.get_by_text("0 / 12000")).to_be_visible()
            await dialog.get_by_role("textbox", name="양식 이름").fill("새 양식")
            await body.fill("a" * 12001)
            await expect(dialog.get_by_role("button", name="저장")).to_be_disabled()
            await body.fill("## 이슈\n- 내용")
            await expect(dialog.get_by_role("button", name="저장")).to_be_enabled()
            # 삭제는 설정 창 위에서 묻고, 취소하면 그 창만 닫힌다
            settings, ask = page.get_by_role("dialog", name="설정"), page.get_by_role("dialog", name="'주간 회의' 양식을 삭제할까요?")
            await settings.get_by_role("button", name="주간 회의 삭제").click()
            await expect(ask.get_by_role("button", name="취소")).to_be_focused()
            await page.wait_for_timeout(250)
            box = await ask.bounding_box()
            assert abs(box["y"] + box["height"] / 2 - page.viewport_size["height"] / 2) < 5, box
            await page.screenshot(path="/tmp/transmeet-template-delete.png")
            await page.keyboard.press("Escape")
            await expect(ask).to_have_count(0)
            await expect(settings.get_by_text("주간 회의", exact=True)).to_be_visible()
            await settings.get_by_role("button", name="주간 회의 삭제").click()
            await ask.get_by_role("button", name="삭제", exact=True).click()
            await expect(settings.get_by_text("주간 회의", exact=True)).to_have_count(0)
            await settings.get_by_role("button", name="설정 닫기").click()
            # 지워진 양식을 쓰던 회의
            await page.get_by_role("navigation", name="회의 기록").get_by_text("요약 테스트 회의 2", exact=True).click()
            await expect(selector).to_have_value("custom:tpl-gone")
            await expect(selector.locator('option[value="custom:tpl-gone"]')).to_have_text("옛 양식 (삭제된 양식)")

        elif name == "rest":
            await page.evaluate("window.__testSockets.findLast(s => s.readyState === 1).close()")
            await page.get_by_role("button", name="요약 재생성", exact=True).click()
            await expect(generated).to_contain_text("공유·보고용")
            assert len(rest_summaries) == 1 and rest_summaries[0]["summaryStyle"] == "report" and rest_summaries[0]["timeZone"]
            assert not await summary_requests()

        if name == "schedule":
            await page.get_by_role("tab", name="요약", exact=True).click()
            await expect(generated).to_be_visible()
            await page.evaluate("""() => {
              const ws = window.__testSockets.findLast(s => s.readyState === 1);
              const emit = (generation, phase, value) => ws.emit({type:'summary_stream', meetingId:'meeting-1',
                summaryGeneration:generation, phase, text:value, summary:value});
              emit('2026-12-24T10:01:00.000Z-b', 'done', '수정한 회의의 요약');
              emit('2026-12-24T10:00:00.000Z-a', 'delta', '이전 초대장');
            }""")
            await expect(page.get_by_text("수정한 회의의 요약", exact=True)).to_be_visible()
        assert not errors, errors
        print(json.dumps({"scenario": name, "passed": True, "saves": len(saves)}, ensure_ascii=False))
    except Exception:
        await page.screenshot(path=f"/tmp/transmeet-summary-styles-{name}-failure.png", full_page=True)
        print(json.dumps({"scenario": name, "errors": errors, "body": (await page.locator("body").inner_text())[-2400:]}, ensure_ascii=False))
        raise
    finally:
        release_read.set()
        search_gate.set()
        select_gate.set()
        picker_gate.set()
        await context.close()


async def main():
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(headless=True, args=[
            "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
        ])
        try:
            only = os.environ.get("TRANSMEET_TEST_SCENARIO")
            for name, options in [
                ("choices", {}),
                ("schedule", {}),
                ("recording_schedule", {}),
                ("switch_schedule", {}),
                ("schedule_timeout", {}),
                ("automatic", {"auto_count": 2}),
                ("end", {"initial_style": "report"}),
                ("rest", {"initial_style": "report"}),
                ("loading", {"initial_style": "report"}),
                ("custom", {}),
            ]:
                if not only or name == only:
                    await scenario(browser, name, **options)
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
