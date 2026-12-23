"""Run against a local dev build configured as in meeting_controls_browser.py.
Meeting services are intercepted; model files are real, pinned local translation models.
"""
import asyncio
import json
import re
from tempfile import TemporaryDirectory
from urllib.parse import urlparse

from playwright.async_api import async_playwright, expect
from meeting_controls_browser import BASE, API, CLIENT_ID, SOCKET, token


async def scenario(ctx, device, name):
    await ctx.add_init_script("if (window === window.top) {delete Navigator.prototype.serviceWorker;" + SOCKET + "}")
    if CLIENT_ID:
        auth = {"client": CLIENT_ID, "id": token(), "access": token(True)}
        await ctx.add_init_script("""(cfg => {
          const prefix = 'CognitoIdentityServiceProvider.' + cfg.client;
          localStorage.setItem(prefix + '.LastAuthUser', 'controls-test');
          for (const [key, value] of Object.entries({idToken: cfg.id, accessToken: cfg.access,
              refreshToken: 'fixture', clockDrift: '0'}))
            localStorage.setItem(prefix + '.controls-test.' + key, value);
        })""" + f"({json.dumps(auth)})")
    page = await ctx.new_page()
    errors, saved, downloads = [], [], []
    page.on("request", lambda request: downloads.append(request.url) if ".gguf" in request.url else None)
    page.on("pageerror", lambda error: errors.append(str(error)))
    m = {"meetingId": "m1", "title": "Demo", "createdAt": "2026-10-28T01:00:00Z", "messageCount": 1}
    msg = {"id": "a", "speaker": "speaker1", "originalText": "Could we schedule a demo on Friday?",
           "translatedText": "금요일에 데모가 가능할까요?", "detectedLanguage": "en", "targetLanguage": "ko",
           "timestamp": "2026-10-28T01:01:00Z"}

    async def api(route):
        path = urlparse(route.request.url).path.removeprefix(urlparse(API).path)
        method = route.request.method
        headers = {"Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"*", "Access-Control-Allow-Methods":"*"}
        if method == "OPTIONS":
            await route.fulfill(status=204, headers=headers)
            return
        if path == "/meetings":
            data = [m] if method == "GET" else m
        elif path.endswith("/messages"):
            if method == "PUT":
                saved.append(route.request.post_data_json)
            data = {"messages": [msg]}
        elif path == "/meetings/m1":
            data = m
        elif path == "/me/summary-templates":
            data = {"templates": []}
        elif path == "/me/email":
            data = {"status": "none"}
        else:
            raise AssertionError((method, path))
        await route.fulfill(json=data, headers=headers)

    async def check_focused_viewport(field):
        if not device.get("is_mobile"):
            return
        await field.tap()
        await expect(field).to_be_focused()
        metrics = await field.evaluate("""field => ({
            font: parseFloat(getComputedStyle(field).fontSize), scale: visualViewport.scale,
            viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth,
            x: window.scrollX, offset: visualViewport.offsetLeft
        })""")
        assert metrics["font"] >= 16 and abs(metrics["scale"] - 1) < .01, metrics
        assert metrics["viewport"] == metrics["content"] and metrics["x"] == metrics["offset"] == 0, metrics

    async def open_settings():
        await page.get_by_role("button", name="설정", exact=True).click()
        full = page.get_by_role("button", name="전체 설정", exact=True)
        if await full.is_visible():
            await full.click()

    async def emit(message):
        await page.evaluate("msg => window.__recordingSockets.find(s => s.readyState === 1).emit(msg)", message)

    async def request(intent):
        handle = await page.wait_for_function("""intent => window.__recordingRequests.filter(r =>
            r.action === 'prepareReply' && r.intent === intent).at(-1)""", arg=intent)
        return await handle.json_value()

    await page.route(API + "/**", api)
    if CLIENT_ID:
        await page.route("https://cognito-idp.*.amazonaws.com/**",
                         lambda r: r.fulfill(json={"Username":"controls-test","UserAttributes":[]}))
    try:
        await page.goto(BASE + "/?meeting=m1")
        section = page.get_by_role("region", name="영어로 답하기")
        input_ko = section.get_by_label("영어로 답하기", exact=True)
        literal = section.get_by_role("textbox", name="일반 번역", exact=True)
        ai = section.get_by_role("textbox", name="제안 답변", exact=True)
        switch = section.get_by_role("switch", name="답변 제안")
        # Hidden, and silent towards the server, until it is turned on in settings.
        await expect(page.locator(".voice-translation")).to_have_count(1)
        await expect(section).to_have_count(0)
        await page.wait_for_timeout(1000)
        assert not await page.evaluate("window.__recordingRequests.some(r => r.action === 'prepareReply')")
        await open_settings()
        show = page.get_by_role("switch", name="영어 답변 제안")
        await expect(show).not_to_be_checked()
        await show.click()
        await expect(show).to_be_checked()
        await page.get_by_role("button", name="설정 닫기", exact=True).click()
        await expect(switch).to_be_checked()
        await expect(section.get_by_text("영어로 답하기", exact=True)).to_have_count(0)
        await expect(section.get_by_text("내가 말할 영어", exact=True)).to_have_count(0)
        auto = await request("")
        await check_focused_viewport(input_ko)
        assert auto["utterance"] == msg["originalText"]
        choice = {"ko": "시간대 묻기", "en": "What time on Friday works for you?"}
        await emit({"type":"meeting_reply", "messageId":auto["messageId"], "phase":"done", "choices":[choice]})
        await section.get_by_role("button", name=choice["ko"]).click()
        await expect(ai).to_have_value(choice["en"])
        await section.get_by_role("button", name="새 답변").click()

        async def translation_request(text):
            handle = await page.wait_for_function("""text => window.__recordingRequests.findLast(r =>
                r.action === 'translateMessage' && r.originalText === text)""", arg=text)
            result = await handle.json_value()
            assert (result["sourceLang"], result["targetLang"]) == ("ko", "en")
            return result

        async def translated(req, text):
            await emit({"type":"subtitle_stream", "messageId":req["messageId"], "phase":"done",
                        "translatedText":text, "speaker":"me"})
        async def geometry():
            return await section.evaluate("""panel => [panel, ...panel.querySelectorAll('textarea')].map(el => {
                const r=el.getBoundingClientRect(); return [r.x,r.y,r.width,r.height]
            })""")

        await input_ko.fill("오전 불가")
        boxes = await geometry()
        old = await request("오전 불가")
        await input_ko.dispatch_event("compositionstart")
        for text in ["오", "오후", "오후 가", "오후 가능"]:
            await input_ko.fill(text)
            assert await geometry() == boxes
        await input_ko.dispatch_event("compositionend")
        await input_ko.press("Enter")
        latest = await request("오후 가능")
        # With suggestions on, only the suggestion is requested and shown.
        await expect(literal).to_have_count(0)
        await expect(ai).to_have_value("")
        await emit({"type":"meeting_reply","messageId":latest["messageId"],"phase":"partial","text":"The afternoon"})
        await expect(ai).to_have_value("The afternoon")
        await emit({"type":"meeting_reply","messageId":old["messageId"],"phase":"done","text":"Obsolete reply"})
        await expect(ai).to_have_value("The afternoon")
        await emit({"type":"meeting_reply","messageId":latest["messageId"],"phase":"error"})
        await section.get_by_role("button",name="제안 답변 다시 시도").click()
        newer = await page.wait_for_function("""old => window.__recordingRequests.find(r =>
            r.action === 'prepareReply' && r.intent === '오후 가능' && r.messageId !== old)""", arg=latest["messageId"])
        await emit({"type":"meeting_reply","messageId":(await newer.json_value())["messageId"],"phase":"done","text":"The afternoon works."})
        await check_focused_viewport(ai)
        await ai.fill("Friday afternoon works.")
        assert await geometry() == boxes
        await input_ko.fill("금요일 오전 가능")
        await expect(ai).to_have_value("Friday afternoon works.")
        assert await ai.get_attribute("readonly") is not None
        assert await geometry() == boxes
        await request("금요일 오전 가능")
        assert not await page.evaluate("window.__recordingRequests.some(r => r.action === 'translateMessage')")
        await switch.click()
        off_literal = await translation_request("금요일 오전 가능")
        await expect(ai).to_have_count(0)
        await translated(off_literal,"Friday morning is possible.")
        await expect(literal).to_have_value("Friday morning is possible.")
        assert (await input_ko.bounding_box())["y"] == boxes[-1][1]
        # Cloud-only: with AI off, typing still requests only a literal translation.
        await input_ko.fill("다음 주 가능")
        cloud_only = await translation_request("다음 주 가능")
        await translated(cloud_only,"Next week is possible.")
        await expect(literal).to_have_value("Next week is possible.")
        assert not await page.evaluate("window.__recordingRequests.some(r => r.action === 'prepareReply' && r.intent === '다음 주 가능')")
        assert await page.locator(".voice-translation").count() == 1

        async def leave_composing(text):
            """Type like a Korean IME that has not committed the last syllable."""
            await section.get_by_role("button", name="새 답변").click()
            cdp = await ctx.new_cdp_session(page)
            await cdp.send("Input.imeSetComposition", {"text": text, "selectionStart": len(text), "selectionEnd": len(text)})
            await expect(input_ko).to_have_value(text)

        chromium = not name.startswith("iPhone")
        if chromium:
            await leave_composing("내일 오전에 봐요")
            await translated(await translation_request("내일 오전에 봐요"), "See you tomorrow morning.")
            await expect(literal).to_have_value("See you tomorrow morning.")
            await input_ko.blur()

        await open_settings()
        prepare_pack = page.get_by_role("button", name="받아서 사용")
        if device.get("is_mobile"):
            await expect(prepare_pack).to_be_in_viewport(ratio=1)
        selector = page.locator("#device-model")
        assert await selector.locator("option").count() == 3
        await expect(selector).to_have_value("kanana")
        await selector.select_option("translategemma")
        await selector.select_option("lfm2")
        await selector.select_option("kanana")
        assert not downloads
        await prepare_pack.click()
        await expect(page.get_by_role("button", name="기기 번역 끄기")).to_be_visible(timeout=160000)
        await expect(page.get_by_text("카카오 Kanana-2-o-1.3B 사용 중")).to_be_visible()
        assert any("kanana-2-o-1.3b" in url for url in downloads)
        await page.get_by_role("button", name="설정 닫기", exact=True).click()
        await section.get_by_role("button", name="새 답변").click()
        await expect(section.get_by_role("group")).to_have_count(0)
        # Block the model host while keeping the app origin available on HTTPS deployments.
        await ctx.route("https://huggingface.co/**", lambda r: r.abort())
        count = await page.evaluate("window.__recordingRequests.filter(r => r.action === 'prepareReply').length")
        await input_ko.fill("금요일 오후에 가능합니다.")
        await expect(literal).to_have_value(re.compile(r"[Ff]riday"), timeout=60000)
        # The small language pack keeps up with typing, even mid-composition.
        await input_ko.fill("월요일 오전에 가능합니다.")
        await expect(literal).to_have_value(re.compile("Monday"), timeout=1500)
        if chromium:
            await leave_composing("화요일 오후")
            await expect(literal).to_have_value(re.compile("Tuesday"), timeout=1500)
            await input_ko.blur()
        assert count == await page.evaluate("window.__recordingRequests.filter(r => r.action === 'prepareReply').length")
        await page.get_by_role("button", name="빠른 번역", exact=True).click()
        await page.get_by_role("button", name="English → 한국어", exact=True).click()
        if device.get("is_mobile"):
            await expect(page.get_by_role("button", name="번역하기", exact=True)).to_be_in_viewport(ratio=1)
        quick_input = page.get_by_label("번역할 내용")
        await check_focused_viewport(quick_input)
        await quick_input.fill("Thank you.")
        await page.get_by_role("button", name="번역하기", exact=True).click()
        await expect(page.get_by_role("dialog").get_by_role("button", name="음성 재생")).to_be_visible(timeout=60000)
        await expect(page.get_by_role("dialog").get_by_text(re.compile("감사|고마"))).not_to_have_count(0)
        await page.get_by_role("button", name="빠른 번역 닫기").click()
        event = {"type":"subtitle_stream", "messageId":"device-1", "speaker":"speaker1",
                 "originalText":"Thank you.", "detectedLanguage":"en", "targetLanguage":"ko",
                 "translationEngine":"device", "timestamp":"2026-10-28T01:04:00Z"}
        await emit({**event, "phase":"stt"})
        await emit({**event, "phase":"done","translatedText":""})
        await expect(page.locator(".voice-translation").last).to_contain_text(re.compile("감사|고마"), timeout=60000)
        for _ in range(40):
            if saved: break
            await asyncio.sleep(.05)
        assert saved and saved[-1]["id"] == "device-1" and saved[-1]["text"]
        assert not await page.evaluate("window.__recordingRequests.some(r => ['ttsRequest','qaRequest'].includes(r.action))")
        # A fresh worker can also use the cached language pack with its host blocked.
        await page.reload()
        await input_ko.fill("금요일 오후에 가능합니다.")
        await expect(literal).to_have_value(re.compile(r"[Ff]riday"), timeout=60000)
        assert not await page.evaluate("window.__recordingRequests.some(r => r.action === 'prepareReply')")
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await expect(switch).not_to_be_checked()
        await switch.click()
        await expect(switch).to_be_checked()
        dual_local = await request("금요일 오후에 가능합니다.")
        await emit({"type":"meeting_reply","messageId":dual_local["messageId"],"phase":"done","text":"How about Friday afternoon?"})
        await expect(ai).to_have_value("How about Friday afternoon?")
        await expect(literal).to_have_count(0)
        assert not await page.evaluate("window.__recordingRequests.some(r => r.action === 'translateMessage')")
        await page.goto(BASE + "/?meeting=m1")
        await expect(switch).not_to_be_checked()
        await switch.click()
        candidate_request = await request("")
        assert candidate_request["utterance"] == msg["originalText"]
        await emit({"type":"meeting_reply", "messageId":candidate_request["messageId"], "phase":"done", "choices":[choice]})
        await section.get_by_role("button", name=choice["ko"]).click()
        await expect(ai).to_have_value(choice["en"])
        await expect(section.get_by_text("내가 말할 영어", exact=True)).to_have_count(0)
        await open_settings()
        await show.click()
        await page.get_by_role("button", name="설정 닫기").click()
        await expect(section).to_have_count(0)
        assert not errors, errors
        print(name, "passed", flush=True)
    except Exception:
        print(name, "browser errors:", errors, "model status:", await page.locator("#device-model").count() and await page.locator("#device-model").locator("..").get_by_role("status").all_text_contents(), flush=True)
        raise
    finally:
        await ctx.close()


async def main():
    async with async_playwright() as p:
        for engine, profile in [(p.chromium, None), (p.chromium, "Pixel 7"), (p.webkit, "iPhone 13")]:
            device = dict(p.devices[profile]) if profile else {"viewport":{"width":1366,"height":850}}
            device.pop("default_browser_type", None)
            # Test a regular browser profile, including disk-backed storage for large models.
            with TemporaryDirectory() as profile_dir:
                ctx = await engine.launch_persistent_context(profile_dir, **device)
                await scenario(ctx, device, profile or "Desktop Chromium")

if __name__ == "__main__":
    asyncio.run(main())
