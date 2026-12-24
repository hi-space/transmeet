"""연결이 끊겨도 녹음이 남는지 실제 브라우저의 오디오 캡처로 확인한다.

NEXT_PUBLIC_API_ENDPOINT=<base>/__ui_api, NEXT_PUBLIC_WS_ENDPOINT=ws://<host>/__ui_ws, 빈 Cognito 설정으로
Next 를 띄운 뒤: TRANSMEET_TEST_URL=http://127.0.0.1:3197 python tests/recording_resilience_browser.py
"""
import asyncio
import json
import os
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright, expect

BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3197").rstrip("/")
if urlparse(BASE).hostname not in ("127.0.0.1", "localhost", "::1"):
    raise ValueError("This fixture must run against a local test server")

# 서버 역할: 순번을 기억해 pong 으로 알리고, 다시 보낸 조각에 ack 한다.
# __mode: 'up' 정상 · 'silent' 소켓은 열려 있지만 응답이 없음 · 'down' 새 연결이 바로 실패
SOCKET = """
window.__log = []; window.__sockets = []; window.__mode = 'up'; window.__autoAck = true;
const Native = window.WebSocket;
class FakeSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSED = 3;
  readyState = 0; bufferedAmount = 0; lastSeq = null;
  constructor(url, protocols) {
    if (!url.includes('/__ui_ws')) return new Native(url, protocols);
    this.id = window.__sockets.push(this) - 1;
    setTimeout(() => {
      if (window.__mode === 'down') { this.readyState = 3; this.onclose?.({code: 1006}); return; }
      this.readyState = 1; this.onopen?.({});
    }, 0);
  }
  send(raw) {
    const data = JSON.parse(raw);
    const heard = window.__mode === 'up';
    window.__log.push({...data, audioData: undefined, bytes: data.audioData?.length, socket: this.id, heard});
    if (!heard) return;
    if (data.action === 'sendAudio') this.lastSeq = data.audioSeq;
    if (data.action === 'ping') this.emit({type: 'pong', audioSeq: this.lastSeq});
    if (data.action === 'recoverAudio' && window.__autoAck)
      this.emit({type: 'recover_ack', audioStream: data.audioStream, audioSeq: data.audioSeq});
  }
  emit(data) { setTimeout(() => this.onmessage?.({data: JSON.stringify(data)}), 0); }
  close(code) { this.readyState = 3; }  // 죽은 네트워크처럼 onclose 를 부르지 않는다
}
window.WebSocket = FakeSocket;
"""

MEETING = {
    "meetingId": "m1", "title": "연결 테스트", "createdAt": "2026-12-23T01:00:00Z", "messageCount": 2,
    "summary": "# 결론\n\n- 출시 연기",
    "messages": [
        {"id": "a", "speaker": "speaker1", "originalText": "First words.", "translatedText": "첫 발언입니다.",
         "detectedLanguage": "en", "targetLanguage": "ko", "timestamp": "2026-12-23T01:00:00Z"},
        {"id": "z", "speaker": "speaker1", "originalText": "Last words.", "translatedText": "마지막 발언입니다.",
         "detectedLanguage": "en", "targetLanguage": "ko", "timestamp": "2026-12-23T01:10:00Z"},
    ],
}


async def open_page(browser):
    context = await browser.new_context(
        viewport={"width": 1280, "height": 900}, permissions=["microphone"], service_workers="block",
        accept_downloads=True,
    )
    await context.add_init_script("delete Navigator.prototype.serviceWorker; delete window.showSaveFilePicker;")
    await context.add_init_script(SOCKET)
    await context.add_init_script("localStorage.setItem('transmeet-settings', JSON.stringify(" + json.dumps({
        "sttProvider": "transcribe", "audioSource": "mic", "sourceLang": "en", "translationTarget": "en",
        "autoSummarizeMessageCount": 0, "ttsAutoPlay": False,
    }) + "))")
    page = await context.new_page()
    page.set_default_timeout(10_000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))

    async def api(route):
        path = urlparse(route.request.url).path.removeprefix("/__ui_api")
        method = route.request.method
        if method == "DELETE":
            await route.fulfill(status=204)
            return
        if path == "/meetings" and method == "POST":
            body = {"meetingId": "new", "title": "새 회의", "createdAt": "2026-12-23T02:00:00Z",
                    "messages": [], "messageCount": 0}
        elif path == "/meetings":
            body = [MEETING]
        elif "templates" in path:
            body = {"templates": []}
        else:
            body = MEETING
        await route.fulfill(content_type="application/json", body=json.dumps(body))

    await page.route("**/__ui_api/**", api)
    await page.goto(BASE + "/?meeting=m1", wait_until="domcontentloaded")
    await expect(page.get_by_text("Last words.", exact=True)).to_be_visible(timeout=15_000)
    return context, page, errors


async def log(page, action):
    return await page.evaluate("a => window.__log.filter(m => m.action === a)", action)


async def wait_for(page, expression, timeout=10_000):
    await page.wait_for_function(expression, timeout=timeout)


async def start(page):
    await page.get_by_role("button", name="녹음 시작", exact=True).click()
    await wait_for(page, "window.__log.filter(m => m.action === 'sendAudio').length >= 2")


async def offline_gap(browser):
    """오프라인 → 보관 → 온라인: 모든 조각이 빠짐없이 한 번 이상 서버에 닿는다."""
    context, page, errors = await open_page(browser)
    await start(page)
    await page.evaluate("window.__mode = 'silent'")
    await page.wait_for_timeout(1500)  # 끊긴 줄 모르고 보낸 조각
    await page.evaluate("window.__mode = 'down'; window.dispatchEvent(new Event('offline'))")
    await expect(page.get_by_text("받아쓰기 멈춤")).to_be_visible()
    await expect(page.get_by_text("녹음은 이 기기에 보관 중입니다")).to_be_visible()
    await page.wait_for_timeout(1500)
    if shots := os.environ.get("SHOTS"):
        await page.screenshot(path=str(Path(shots) / "offline.png"))
    await page.evaluate("window.__mode = 'up'; window.dispatchEvent(new Event('online'))")
    await wait_for(page, "window.__log.some(m => m.action === 'recoverEnd')")
    await expect(page.get_by_text("받아쓰기 멈춤")).to_have_count(0)
    await expect(page.get_by_text("녹음은 이 기기에 보관 중입니다")).to_have_count(0)
    entries = await page.evaluate("window.__log")
    heard = {m["audioSeq"] for m in entries if m["action"] in ("sendAudio", "recoverAudio") and m["heard"]}
    made = {m["audioSeq"] for m in entries if m["action"] in ("sendAudio", "recoverAudio")}
    lost_live = [m for m in entries if m["action"] == "sendAudio" and not m["heard"]]
    assert lost_live, "the silent window must have swallowed live audio"
    assert heard == made == set(range(max(made) + 1)), (heard, made)
    resumed = [m["action"] for m in entries if m["socket"] == max(e["socket"] for e in entries)]
    assert resumed[0:2] == ["auth", "resume"], resumed[:4]
    assert "startRecording" in resumed

    # 끊긴 사이의 발화는 말한 시각 자리에 들어간다
    await page.evaluate("""window.__sockets.at(-1).emit({type: 'import_message', meetingId: 'm1', importId: '',
      message: {id: 'mid', speaker: 'speaker1', originalText: 'Said while offline.', translatedText: '',
        detectedLanguage: 'en', timestamp: '2026-12-23T01:05:00Z'}})""")
    middle = page.get_by_text("Said while offline.", exact=True)
    await expect(middle).to_be_visible()
    order = [(await page.get_by_text(t, exact=True).bounding_box())["y"]
             for t in ("First words.", "Said while offline.", "Last words.")]
    assert order == sorted(order), order
    assert not errors, errors
    await context.close()


async def silent_death(browser):
    """offline 이벤트 없이 응답만 끊겨도 스스로 알아채고 다시 연결한다."""
    context, page, errors = await open_page(browser)
    await start(page)
    sockets = await page.evaluate("window.__sockets.length")
    await page.evaluate("window.__mode = 'silent'")
    await wait_for(page, f"window.__sockets.length > {sockets}", timeout=45_000)
    await page.evaluate("window.__mode = 'up'")
    assert not errors, errors
    await context.close()


async def end_sends_held_audio_first(browser):
    context, page, errors = await open_page(browser)
    await start(page)
    await page.evaluate("window.__autoAck = false; window.__mode = 'down'; window.dispatchEvent(new Event('offline'))")
    await page.wait_for_timeout(1500)
    await page.evaluate("window.__mode = 'up'; window.dispatchEvent(new Event('online'))")
    await wait_for(page, "window.__log.filter(m => m.action === 'startRecording').length === 2")
    await page.get_by_role("button", name="회의 종료", exact=True).click()
    await page.get_by_role("alertdialog").get_by_role("button", name="종료", exact=True).click()
    await wait_for(page, "window.__log.some(m => m.action === 'endMeeting')")
    actions = [m["action"] for m in await page.evaluate("window.__log")]
    assert "recoverAudio" in actions[:actions.index("endMeeting")]
    assert not errors, errors
    await context.close()


async def export(browser):
    context, page, errors = await open_page(browser)
    await page.get_by_role("button", name="녹음 작업 더보기").click()
    await page.get_by_role("button", name="회의록 내보내기").click()
    await page.get_by_role("switch", name="대화 전체 포함").click()
    if shots := os.environ.get("SHOTS"):
        await page.screenshot(path=str(Path(shots) / "export.png"))
    async with page.expect_download() as info:
        await page.get_by_role("button", name="Markdown 파일로 저장").click()
    download = await info.value
    text = Path(await download.path()).read_text()
    assert download.suggested_filename == "2026-12-23 연결 테스트.md", download.suggested_filename
    assert "## 요약\n\n### 결론" in text and "First words.\n  첫 발언입니다." in text, text
    await expect(page.get_by_role("heading", name="회의록 내보내기")).to_have_count(0)
    assert not errors, errors
    await context.close()


async def main():
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(args=[
            "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
        ])
        cases = (offline_gap, silent_death, end_sends_held_audio_first, export)
        results = await asyncio.gather(*(case(browser) for case in cases), return_exceptions=True)
        await browser.close()
    for case, result in zip(cases, results):
        print("FAIL" if result else "ok", case.__name__, repr(result)[:900] if result else "")
    if any(results):
        raise SystemExit(1)


asyncio.run(main())
