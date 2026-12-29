"""Local-only checks for notes and conversation visibility; APIs are intercepted."""
import asyncio
import json
import os
from urllib.parse import urlparse
from playwright.async_api import async_playwright, expect
from meeting_controls_browser import SOCKET, token

BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3187").rstrip("/")
API = os.environ.get("TRANSMEET_TEST_API_ENDPOINT", BASE + "/__ui_api").rstrip("/")
CLIENT_ID = os.environ.get("TRANSMEET_TEST_CLIENT_ID", "")
USER_POOL_ID = os.environ.get("TRANSMEET_TEST_USER_POOL_ID", "")


async def scenario(browser, width):
    context = await browser.new_context(viewport={"width": width, "height": 900}, permissions=["microphone"])
    await context.add_init_script("""
      if (window === window.top) {
        delete Navigator.prototype.serviceWorker;
        if (!localStorage.getItem('notes-test-initialized')) {
          localStorage.setItem('notes-test-initialized', 'true');
          localStorage.setItem('transmeet-settings', JSON.stringify({
            ttsAutoPlay: false, autoSummarizeMessageCount: 0
          }));
        }
      }
    """ + SOCKET)
    await context.add_init_script("""
      const NativeAudioContext = window.AudioContext;
      window.__audioContexts = [];
      window.AudioContext = class extends NativeAudioContext {
        constructor(...args) { super(...args); window.__audioContexts.push(this); }
      };
    """)
    if CLIENT_ID:
        config = {"client": CLIENT_ID, "id": token(), "access": token(True)}
        await context.add_init_script("""(config => {
          if (window !== window.top) return;
          const prefix = `CognitoIdentityServiceProvider.${config.client}`;
          localStorage.setItem(`${prefix}.LastAuthUser`, 'controls-test');
          for (const [key, value] of Object.entries({
            idToken: config.id, accessToken: config.access,
            refreshToken: 'test-refresh', clockDrift: '0'
          })) localStorage.setItem(`${prefix}.controls-test.${key}`, value);
        })""" + f"({json.dumps(config)})")
    page = await context.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    saved = []
    posts = []
    fail_next = False
    meeting = {"meetingId": "m1", "title": "메모 테스트", "createdAt": "2026-11-21T00:00:00Z", "messageCount": 1}
    other_meeting = {**meeting, "meetingId": "m2", "title": "다른 회의"}

    async def route_api(route):
        nonlocal fail_next
        path = urlparse(route.request.url).path.removeprefix(urlparse(API).path)
        method = route.request.method
        headers = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*",
                   "Access-Control-Allow-Methods": "*"}
        if method == "OPTIONS":
            await route.fulfill(status=204, headers=headers)
            return
        if method == "POST" and path == "/meetings/m1/messages":
            body = route.request.post_data_json
            posts.append(body)
            if fail_next:
                fail_next = False
                await route.fulfill(status=500, headers=headers, body="save failed")
                return
            result = {**body, "originalText": body["text"], "translatedText": "", "speaker": "me", "noteOnly": True}
            saved.append(result)
        elif path == "/meetings":
            result = meeting if method == "POST" else [meeting, other_meeting]
        elif path == "/meetings/m1/messages":
            result = {"messages": saved}
        elif path.startswith("/meetings/m1"):
            result = meeting
        elif path == "/meetings/m2/messages":
            result = {"messages": []}
        elif path.startswith("/meetings/m2"):
            result = other_meeting
        elif path == "/me/summary-templates":
            result = {"templates": []}
        elif path == "/me/notion":
            result = {"available": True, "connected": False}
        elif path == "/me/email":
            result = {"email": "test@example.com", "status": "none"}
        else:
            raise AssertionError(f"Unexpected API {method} {path}")
        await route.fulfill(headers=headers, content_type="application/json", body=json.dumps(result))

    await page.route(API + "/**", route_api)
    if USER_POOL_ID:
        async def cognito(route):
            await route.fulfill(content_type="application/json", body=json.dumps({
                "Username": "controls-test", "UserAttributes": [
                    {"Name": "email", "Value": "controls@example.com"},
                    {"Name": "email_verified", "Value": "true"},
                ],
            }))
        await page.route("https://cognito-idp.*.amazonaws.com/**", cognito)
    await page.goto(BASE + "/?meeting=m1")
    await page.wait_for_function("window.__recordingSockets.some(s => s.readyState === 1)")
    await page.get_by_role("tab", name="메모", exact=True).click()
    replies = page.get_by_role("switch", name="답변받기", exact=True)
    await expect(replies).to_be_checked()
    await replies.click()
    textbox = page.get_by_role("textbox", name="메모 입력")
    await textbox.fill("답변 없이 보관할 메모")
    await textbox.press("Enter")
    await expect(page.get_by_text("답변 없이 보관할 메모", exact=True)).to_be_visible()
    await expect(page.get_by_text("저장 중…", exact=True)).to_have_count(0)
    assert len(saved) == 1
    assert not await page.evaluate("window.__recordingRequests.some(r => ['ttsRequest','qaRequest'].includes(r.action))")

    fail_next = True
    await textbox.fill("실패 후 다시 저장")
    await textbox.press("Enter")
    retry = page.get_by_role("button", name="메모 저장 재시도")
    await expect(retry).to_be_visible()
    for title in ["다른 회의", "메모 테스트"]:
        if width < 1024:
            await page.get_by_role("button", name="회의 목록 열기", exact=True).click()
        await page.get_by_role("navigation", name="회의 기록").get_by_text(title, exact=True).click()
    # Opening a meeting shows its summary first; the unsaved note is still in its tab.
    await page.get_by_role("tab", name="메모", exact=True).click()
    await expect(retry).to_be_visible()
    await retry.click()
    await expect(retry).to_have_count(0)
    assert posts[-1]["id"] == posts[-2]["id"]
    assert posts[-1]["timestamp"] == posts[-2]["timestamp"]

    translate = page.get_by_role("switch", name="영어로 번역", exact=True)
    await expect(translate).not_to_be_checked()
    count_of = "action => window.__recordingRequests.filter(r => r.action === action).length"
    answer = """text => {
      const request = window.__recordingRequests.filter(r => r.action === 'qaRequest').at(-1);
      window.__recordingSockets.find(s => s.readyState === 1).emit({
        type:'qa_stream', messageId:request.messageId, phase:'done', answer:text});
    }"""

    # 답변받기만: 번역 없이 메모로 저장하고 바로 묻는다.
    await replies.click()
    await textbox.fill("누가 담당이지?")
    await textbox.press("Enter")
    await expect(page.get_by_text("답변 작성 중…", exact=True)).to_be_visible()
    assert await page.evaluate(count_of, "ttsRequest") == 0
    assert await page.evaluate(count_of, "qaRequest") == 1
    assert posts[-1]["text"] == "누가 담당이지?"
    assert await page.evaluate("window.__recordingRequests.find(r => r.action === 'qaRequest').meetingId") == "m1"
    event = """event => {
      const request = window.__recordingRequests.filter(r => r.action === 'qaRequest').at(-1);
      window.__recordingSockets.find(s => s.readyState === 1).emit({
        type:'qa_stream', messageId:request.messageId, ...event});
    }"""
    await page.evaluate(event, {"phase": "delta", "text": "찾아보겠습니다"})
    await page.evaluate(event, {"phase": "search", "tool": "aws_docs_search", "query": "Lambda timeout"})
    await expect(page.get_by_text("AWS 문서에서 찾는 중: Lambda timeout", exact=True)).to_be_visible()
    await expect(page.get_by_text("찾아보겠습니다")).to_have_count(0)
    await page.evaluate(event, {"phase": "delta", "text": "30분입니다 [W1"})
    await expect(page.get_by_text("30분입니다", exact=True)).to_be_visible()
    await page.evaluate(answer, "번역 없는 답변입니다.")
    await expect(page.get_by_text("번역 없는 답변입니다.", exact=True)).to_be_visible()
    await expect(page.get_by_text("답변 작성 중…", exact=True)).to_have_count(0)

    # 영어로 번역만: 답변을 요청하지 않는다.
    await replies.click()
    await translate.click()
    await textbox.fill("다음 주에 다시 이야기하죠")
    await textbox.press("Enter")
    await page.wait_for_function("window.__recordingRequests.some(r => r.action === 'ttsRequest')")
    await page.evaluate("""() => {
      const request = window.__recordingRequests.find(r => r.action === 'ttsRequest');
      window.__recordingSockets.find(s => s.readyState === 1).emit({type:'tts_stream',
        messageId:request.messageId, phase:'done', translatedText:"Let's talk again next week.",
        timestamp:new Date().toISOString()});
    }""")
    await expect(page.locator(".note-message").get_by_text("Let's talk again next week.", exact=True)).to_be_visible()
    await expect(textbox).to_be_enabled()
    assert await page.evaluate(count_of, "qaRequest") == 1
    await page.screenshot(path=f"/tmp/notes-toggles-{width}.png")

    # 둘 다: 번역이 끝난 뒤 묻는다.
    await replies.click()
    await textbox.fill("이 메모에는 답변해 줘")
    await textbox.press("Enter")
    await page.wait_for_function("window.__recordingRequests.filter(r => r.action === 'ttsRequest').length === 2")
    # Changing the switch while the response is in flight must not change that request.
    await replies.click()
    await page.evaluate("""() => {
      const request = window.__recordingRequests.filter(r => r.action === 'ttsRequest').at(-1);
      const socket = window.__recordingSockets.find(s => s.readyState === 1);
      socket.emit({type:'tts_stream', messageId:request.messageId, phase:'done',
        translatedText:'Please answer this note.', timestamp:new Date().toISOString()});
    }""")
    await page.wait_for_function("window.__recordingRequests.filter(r => r.action === 'qaRequest').length === 2")
    await page.evaluate(answer, "요청한 답변입니다.")
    await translate.click()
    await expect(page.get_by_text("요청한 답변입니다.", exact=True)).to_be_visible()

    await page.get_by_role("button", name="녹음 시작", exact=True).click()
    try:
        await page.wait_for_function("window.__recordingRequests.some(r => r.action === 'sendAudio')", timeout=10000)
    except Exception:
        print(await page.evaluate("""() => ({
          contexts:window.__audioContexts.map(c => ({state:c.state, rate:c.sampleRate})),
          streams:window.__capturedStreams.map(s=>s.getTracks().map(t=>({state:t.readyState, muted:t.muted}))),
          requests:window.__recordingRequests.map(r=>r.action)
        })"""), flush=True)
        print(errors, flush=True)
        raise
    await page.get_by_role("button", name="설정", exact=True).click()
    if width < 1024:
        await page.get_by_role("button", name="전체 설정", exact=True).click()
    await page.get_by_role("tab", name="화면", exact=True).click()
    visible = page.get_by_role("switch", name="대화 표시", exact=True)
    await expect(visible).to_be_checked()
    await visible.click()
    await page.get_by_role("button", name="설정 닫기", exact=True).click()
    await expect(page.get_by_role("tabpanel", name="대화", exact=True)).to_have_count(0)
    await expect(textbox).to_be_visible()
    # The heading button drives the same setting, and hiding keeps the open tool.
    conversation = page.get_by_role("tabpanel", name="대화", exact=True)
    await page.get_by_role("button", name="대화 보이기", exact=True).click()
    await expect(conversation).to_be_visible()
    if width >= 1024:
        await page.get_by_role("tab", name="요약", exact=True).click()
        await page.get_by_role("button", name="대화 숨기기", exact=True).click()
        await page.get_by_role("button", name="대화 보이기", exact=True).click()
        await page.get_by_role("button", name="대화 숨기기", exact=True).click()
        await expect(page.get_by_role("tabpanel", name="요약", exact=True)).to_be_visible()
        await page.get_by_role("tab", name="메모", exact=True).click()
    else:
        await page.get_by_role("button", name="대화 숨기기", exact=True).click()
    await expect(conversation).to_have_count(0)
    await expect(textbox).to_be_visible()
    await page.get_by_role("button", name="대화 보이기", exact=True).click()
    await page.get_by_role("button", name="대화 숨기기", exact=True).click()
    count = await page.evaluate("window.__recordingRequests.filter(r => r.action === 'sendAudio').length")
    await page.wait_for_function("count => window.__recordingRequests.filter(r => r.action === 'sendAudio').length > count", arg=count)
    await page.evaluate("""async () => {
      Object.defineProperty(document, 'visibilityState', {configurable:true, value:'hidden'});
      await window.__audioContexts.at(-1).suspend();
    }""")
    await page.wait_for_function("window.__audioContexts.at(-1).state === 'running'")
    assert await page.evaluate("document.visibilityState") == "hidden"
    count = await page.evaluate("window.__recordingRequests.filter(r => r.action === 'sendAudio').length")
    await page.wait_for_function("count => window.__recordingRequests.filter(r => r.action === 'sendAudio').length > count", arg=count)
    # A muted microphone represents a different interruption: resume must wait
    # for the browser to restore the input, even when the page is visible again.
    await page.evaluate("""async () => {
      const track = window.__capturedStreams.at(-1).getAudioTracks()[0];
      Object.defineProperty(track, 'muted', {configurable:true, value:true});
      track.dispatchEvent(new Event('mute'));
      await window.__audioContexts.at(-1).suspend();
    }""")
    interruption = page.get_by_role("status").filter(has_text="녹음이 중단됐습니다.")
    await expect(interruption).to_be_visible()
    await page.evaluate("""() => {
      Object.defineProperty(document, 'visibilityState', {configurable:true, value:'visible'});
      const track = window.__capturedStreams.at(-1).getAudioTracks()[0];
      Object.defineProperty(track, 'muted', {configurable:true, value:false});
      track.dispatchEvent(new Event('unmute'));
      document.dispatchEvent(new Event('visibilitychange'));
    }""")
    try:
        await expect(interruption).to_have_count(0)
    except Exception:
        print("recovery:", await page.evaluate("""() => ({
          state:window.__audioContexts.at(-1).state, visibility:document.visibilityState,
          tracks:window.__capturedStreams.flatMap(s=>s.getTracks().map(t=>({state:t.readyState,muted:t.muted})))
        })"""), flush=True)
        raise
    await page.wait_for_function("window.__audioContexts.at(-1).state === 'running'")
    stop = page.get_by_role("button", name="녹음 일시정지", exact=True)
    await expect(stop).to_be_visible()
    box = await stop.bounding_box()
    assert box["x"] >= 0 and box["x"] + box["width"] <= width
    await stop.click()
    assert await page.evaluate("window.__capturedStreams.every(s => s.getTracks().every(t => t.readyState === 'ended'))")
    await page.evaluate("window.__recordingSockets.filter(s=>s.readyState===1).forEach(s=>s.close())")
    await textbox.fill("답변 연결 없이도 메모 저장")
    await textbox.press("Enter")
    await expect(page.get_by_text("저장 중…", exact=True)).to_have_count(0)
    await expect(page.get_by_text("답변 연결 없이도 메모 저장", exact=True)).to_be_visible()
    await replies.click()
    await textbox.fill("답변 서버가 연결될 때까지 유지할 입력")
    await textbox.press("Enter")
    await expect(page.get_by_role("form", name="메모 작성").get_by_role("alert")).to_contain_text("서버에 연결 중")
    await expect(textbox).to_have_value("답변 서버가 연결될 때까지 유지할 입력")
    await replies.click()
    await page.goto(BASE + "/?meeting=m1")
    await expect(page.get_by_role("tabpanel", name="대화", exact=True)).to_have_count(0)
    await page.get_by_role("tab", name="메모", exact=True).click()
    await expect(replies).not_to_be_checked()
    await expect(page.get_by_text("답변 없이 보관할 메모", exact=True)).to_be_visible()
    assert not errors, errors
    await page.screenshot(path=f"/tmp/transmeet-notes-{width}.png", full_page=True)
    print(json.dumps({"width": width, "passed": True}))
    await context.close()


async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"])
        try:
            for width in [1280, 375]:
                await scenario(browser, width)
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
