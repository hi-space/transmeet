"""Local-only checks for note anchors, editing and deletion; APIs are intercepted."""
import asyncio
import json
from urllib.parse import urlparse
from playwright.async_api import async_playwright, expect
from meeting_controls_browser import SOCKET, token
from notes_browser import API, BASE, CLIENT_ID, USER_POOL_ID


def said(i, ko, minute):
    return {"id": f"u{i}", "speaker": "speaker1", "originalText": f"Utterance {i} in English.",
            "translatedText": ko, "detectedLanguage": "en", "targetLanguage": "ko",
            "timestamp": f"2026-11-21T01:{minute:02d}:00.000Z"}


async def scenario(browser, width):
    context = await browser.new_context(viewport={"width": width, "height": 800})
    await context.add_init_script("""
      if (window === window.top) {
        delete Navigator.prototype.serviceWorker;
        if (!localStorage.getItem('transmeet-settings'))
          localStorage.setItem('transmeet-settings', JSON.stringify({
            ttsAutoPlay: false, autoSummarizeMessageCount: 0, receiveReplies: false
          }));
      }
    """ + SOCKET)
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
    messages = [said(i, f"{i}번째 발언입니다. 출시 일정과 예산을 논의했습니다.", i) for i in range(1, 25)]
    messages.append({"id": "n1", "speaker": "me", "originalText": "가격이 비싼 듯", "translatedText": "",
                     "detectedLanguage": "", "noteOnly": True, "timestamp": "2026-11-21T01:03:30.000Z"})
    messages.append({"id": "n2", "speaker": "me", "originalText": "Who is the owner?",
                     "translatedText": "담당자가 누구지?", "detectedLanguage": "ko",
                     "timestamp": "2026-11-21T01:10:30.000Z",
                     "qaResponse": "출시는 3월입니다 [1](#cite-1). 한도는 30분입니다 [2](#cite-2). "
                                   "![그림](https://evil.example/x.png?q=secret) [눌러 보기](https://evil.example/y)",
                     "qaSources": [
                         {"kind": "meeting", "messageId": "u5", "at": "2026-11-21T01:05:00.000Z", "text": "5번째 발언입니다."},
                         {"kind": "web", "url": "https://docs.aws.amazon.com/lambda/", "title": "Lambda quotas"}]})
    meeting = {"meetingId": "m1", "title": "메모 위치 테스트", "createdAt": "2026-11-21T01:00:00Z",
               "messageCount": len(messages), "summary": "", "briefMessageCount": 24}
    fail = {"PUT": False, "DELETE": False}

    async def route_api(route):
        path = urlparse(route.request.url).path.removeprefix(urlparse(API).path)
        method = route.request.method
        headers = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*",
                   "Access-Control-Allow-Methods": "*"}
        if method == "OPTIONS":
            return await route.fulfill(status=204, headers=headers)
        if path.startswith("/meetings/m1/messages/"):
            note_id = path.rsplit("/", 1)[1]
            if fail[method]:
                fail[method] = False
                return await route.fulfill(status=500, headers=headers, body="failed")
            if method == "DELETE":
                messages[:] = [m for m in messages if m["id"] != note_id]
                return await route.fulfill(status=204, headers=headers)
            edited = "2026-11-21T02:00:00.000Z"
            for m in messages:
                if m["id"] == note_id:
                    m.update(originalText=route.request.post_data_json["text"], translatedText="",
                             noteOnly=True, editedAt=edited)
            result = {"id": note_id, "editedAt": edited}
        elif path == "/meetings/m1/messages":
            result = {"messages": messages}
        elif path == "/meetings":
            result = meeting if method == "POST" else [meeting]
        elif path.startswith("/meetings/m1"):
            result = meeting
        elif path == "/me/summary-templates":
            result = {"templates": []}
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
                    {"Name": "email", "Value": "controls@example.com"}, {"Name": "email_verified", "Value": "true"}]}))
        await page.route("https://cognito-idp.*.amazonaws.com/**", cognito)

    await page.goto(BASE + "/?meeting=m1")
    await page.wait_for_function("window.__recordingSockets.some(s => s.readyState === 1)")
    voice = page.get_by_role("tabpanel", name="대화", exact=True)
    if width < 1024:
        await page.get_by_role("tab", name="대화", exact=True).click()

    # 메모 표식은 그때 나온 말 바로 뒤에 있고, 누르면 메모 탭의 카드로 간다.
    marker = voice.get_by_role("button", name="메모 열기: 가격이 비싼 듯")
    assert await marker.evaluate("e => e.previousElementSibling.dataset.messageId") == "u3"
    await marker.scroll_into_view_if_needed()
    await page.screenshot(path=f"/tmp/notes-anchor-voice-{width}.png")
    await marker.click()
    card = page.locator('.note-message[data-message-id="n1"]')
    await expect(card).to_be_in_viewport()
    await expect(card).to_contain_text("3번째 발언입니다")

    # 카드의 발언을 누르면 대화의 그 자리로 돌아간다.
    await card.get_by_role("button", name="대화에서 보기").click()
    await expect(voice.locator('[data-message-id="u3"]')).to_be_in_viewport()

    async def open_notes():
        if width < 1024:
            await page.get_by_role("tab", name="메모", exact=True).click()

    await open_notes()
    # 수정: 실패하면 고친 글을 잃지 않고, 다시 누르면 저장된다.
    fail["PUT"] = True
    await card.get_by_role("button", name="메모 수정").click()
    editor = card.get_by_role("textbox", name="메모 내용 수정")
    await expect(editor).to_be_focused()
    await editor.fill("가격 협상 필요")
    await editor.press("Enter")
    await expect(card.get_by_role("alert")).to_contain_text("수정하지 못했습니다")
    await expect(editor).to_have_value("가격 협상 필요")
    await page.screenshot(path=f"/tmp/notes-anchor-edit-{width}.png")
    await card.get_by_role("button", name="저장", exact=True).click()
    await expect(editor).to_have_count(0)
    await expect(card).to_contain_text("가격 협상 필요")
    await expect(card).to_contain_text("수정됨")
    # Esc 는 저장하지 않고 닫는다.
    await card.get_by_role("button", name="메모 수정").click()
    await editor.fill("버릴 글")
    await editor.press("Escape")
    await expect(card).to_contain_text("가격 협상 필요")

    # 답변받기로 보낸 글을 고치면 영어 번역이 사라진다.
    question = page.locator('.note-message[data-message-id="n2"]')
    await expect(question).to_contain_text("Who is the owner?")
    # 저장된 답변: 번호를 누르면 근거 발언으로 가고, 외부 자료는 링크로 열린다.
    await expect(question).to_contain_text("회의 발언과 외부 자료를 근거로 답했습니다")
    # 답변 글에 섞인 바깥 이미지·링크는 글로만 보인다.
    await expect(question).to_contain_text("그림 눌러 보기")
    await expect(question.locator("img, a[href*='evil']")).to_have_count(0)
    link = question.get_by_role("link", name="Lambda quotas")
    await expect(link).to_have_attribute("href", "https://docs.aws.amazon.com/lambda/")
    await question.scroll_into_view_if_needed()
    await page.screenshot(path=f"/tmp/notes-answer-{width}.png")
    await question.get_by_role("button", name="근거 1").click()
    await expect(voice.locator('[data-message-id="u5"]')).to_be_in_viewport()
    await open_notes()
    await question.get_by_role("button", name="메모 수정").click()
    await question.get_by_role("textbox", name="메모 내용 수정").fill("담당자 확인하기")
    await question.get_by_role("button", name="저장", exact=True).click()
    await expect(question).to_contain_text("담당자 확인하기")
    await expect(question).not_to_contain_text("Who is the owner?")
    await expect(question).not_to_contain_text("출시는 3월입니다")

    # 삭제: 한 번 확인하고, 실패하면 남아 있다.
    fail["DELETE"] = True
    await question.get_by_role("button", name="메모 삭제").click()
    await expect(question).to_contain_text("이 메모를 지울까요?")
    await page.screenshot(path=f"/tmp/notes-anchor-delete-{width}.png")
    await question.get_by_role("button", name="지우기", exact=True).click()
    await expect(question.get_by_role("alert")).to_contain_text("삭제하지 못했습니다")
    await question.get_by_role("button", name="지우기", exact=True).click()
    await expect(question).to_have_count(0)

    # 말하는 도중에 쓰기 시작한 메모는 그 발언 뒤, 다 쓰는 동안 나온 다음 발언보다는 앞에 붙는다.
    emit = "m => window.__recordingSockets.find(s => s.readyState === 1).emit(m)"
    now = "() => new Date().toISOString()"

    async def speak(i):
        await page.evaluate(emit, {"type": "subtitle_stream", "phase": "stt", "messageId": f"live{i}",
                                   "speaker": "speaker1", "originalText": f"Live sentence {i}.",
                                   "detectedLanguage": "en", "targetLanguage": "ko",
                                   "timestamp": await page.evaluate(now)})
        await page.evaluate(emit, {"type": "subtitle_stream", "phase": "done", "messageId": f"live{i}",
                                   "speaker": "speaker1", "originalText": f"Live sentence {i}.",
                                   "translatedText": f"실시간 발언 {i}.", "detectedLanguage": "en",
                                   "targetLanguage": "ko", "timestamp": await page.evaluate(now)})

    await speak(1)
    box = page.get_by_role("textbox", name="메모 입력")
    await box.fill("방금 그")
    await page.wait_for_timeout(50)
    # 병합되지 않도록 언어가 다른 발언으로 새 말풍선을 만든다.
    await page.evaluate(emit, {"type": "subtitle_stream", "phase": "stt", "messageId": "live2",
                               "speaker": "speaker1", "originalText": "다음 주제로 넘어갑니다.",
                               "detectedLanguage": "ko", "targetLanguage": "en",
                               "timestamp": await page.evaluate(now)})
    await box.fill("방금 그 얘기 다시 확인")
    await box.press("Enter")
    fresh = page.locator(".note-message").filter(has_text="방금 그 얘기 다시 확인")
    await expect(fresh).to_contain_text("실시간 발언 1.")

    # 새로 고쳐도 수정·삭제가 남아 있다.
    await page.goto(BASE + "/?meeting=m1")
    await page.get_by_role("tab", name="메모", exact=True).click()
    await expect(card).to_contain_text("가격 협상 필요")
    await expect(question).to_have_count(0)
    assert not errors, errors
    print(json.dumps({"width": width, "passed": True}))
    await context.close()


async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        try:
            await asyncio.gather(*(scenario(browser, width) for width in [1280, 375]))
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
