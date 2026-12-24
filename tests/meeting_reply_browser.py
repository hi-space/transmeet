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

FAKE_MEDIA = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"]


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
    # Automated browsers cannot run the real built-in translator; this one keeps its download rule.
    await ctx.add_init_script("""(() => {
      let stored = false
      window.Translator = {
        availability: async () => stored ? 'available' : 'downloadable',
        async create({sourceLanguage, targetLanguage}) {
          if (!stored && !navigator.userActivation.isActive) throw new DOMException('', 'NotAllowedError')
          stored = true
          return {translate: async (text) => `${sourceLanguage}-${targetLanguage}: ${text}`, destroy() {}}
        },
      }
    })()""")
    page = await ctx.new_page()
    errors, saved, downloads, packs = [], [], [], []
    page.on("request", lambda request: packs.append(request.url) if "moz-fx-translations" in request.url else None)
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
        elif path == "/me/notion":
            data = {"connected": False}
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
        show = page.get_by_role("switch", name="실시간 미팅 어시스턴트")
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
        button = section.get_by_role("button", name=choice["ko"])
        await button.click()
        await expect(ai).to_have_value(choice["en"])
        # The buttons stay available while a reply is shown or typed.
        await expect(button).to_be_visible()
        await section.get_by_role("button", name="새 답변").click()
        await expect(button).to_be_visible()
        sizes = [await box.bounding_box() for box in (literal, input_ko)]
        assert sizes[0]["height"] == sizes[1]["height"] <= 48 and sizes[0]["width"] == sizes[1]["width"], sizes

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
        old = await translation_request("오전 불가")
        await input_ko.dispatch_event("compositionstart")
        for text in ["오", "오후", "오후 가", "오후 가능"]:
            await input_ko.fill(text)
            assert await geometry() == boxes
        await input_ko.dispatch_event("compositionend")
        latest = await translation_request("오후 가능")
        await emit({"type":"subtitle_stream","messageId":latest["messageId"],"phase":"translating","partialTranslation":"The afternoon","speaker":"me"})
        await expect(literal).to_have_value("The afternoon")
        # The server is asked while typing continues, not only once it pauses.
        await translated(old, "Obsolete translation")
        await expect(literal).to_have_value("The afternoon")
        await translated(latest, "")
        await section.get_by_label("다시 시도", exact=True).click()
        newer = await page.wait_for_function("""old => window.__recordingRequests.find(r =>
            r.action === 'translateMessage' && r.originalText === '오후 가능' && r.messageId !== old)""", arg=latest["messageId"])
        await translated(await newer.json_value(), "The afternoon works.")
        await expect(literal).to_have_value("The afternoon works.")
        assert await geometry() == boxes
        await expect(button).to_be_visible()
        # Typing uses the fast server model; the AI button asks the selected one.
        assert (await newer.json_value())["fast"] is True
        await section.get_by_role("button", name="AI로 다시 번역").click()
        chosen = await page.wait_for_function("""() => window.__recordingRequests.find(r =>
            r.action === 'translateMessage' && r.originalText === '오후 가능' && !r.fast)""")
        await translated(await chosen.json_value(), "Afternoon works for me.")
        await expect(section.get_by_role("textbox", name="AI 번역", exact=True)).to_have_value("Afternoon works for me.")
        await check_focused_viewport(literal)
        await section.get_by_role("button", name="새 답변").click()
        seen = "window.__recordingRequests.filter(r => r.action === 'translateMessage').length"
        before = await page.evaluate(seen)
        await input_ko.press_sequentially("금요일 오후 세 시에 만나서 이야기하면 좋겠습니다", delay=80)
        asked = await page.evaluate("window.__recordingRequests.filter(r => r.action === 'translateMessage')")
        assert len(asked) - before >= 4, len(asked) - before
        # A superseded answer is shown at once; an older one arriving later is not.
        await translated(asked[-2], "Friday at three")
        await expect(literal).to_have_value("Friday at three")
        await translated(asked[-3], "Friday")
        final = await translation_request("금요일 오후 세 시에 만나서 이야기하면 좋겠습니다")
        await expect(literal).to_have_value("Friday at three")
        await translated(final, "Friday at three works.")
        await expect(literal).to_have_value("Friday at three works.")
        await literal.fill("Friday afternoon works.")
        await expect(literal).to_have_value("Friday afternoon works.")
        # Typed text is only translated; suggestions are the buttons shown while the input is empty.
        assert not await page.evaluate("window.__recordingRequests.some(r => r.action === 'prepareReply' && r.intent)")
        assert not packs
        prepared = "window.__recordingRequests.filter(r => r.action === 'prepareReply').length"
        await switch.click()
        await expect(button).to_have_count(0)
        count = await page.evaluate(prepared)
        await section.get_by_role("button", name="새 답변").click()
        await page.wait_for_timeout(800)
        assert count == await page.evaluate(prepared)
        await switch.click()
        await page.wait_for_function("count => " + prepared + " > count", arg=count)
        await input_ko.fill("다음 주")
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
        device_switch = page.get_by_role("switch", name="기기 번역 사용")
        prepare_pack = page.get_by_role("button", name="받아서 사용")
        await expect(device_switch).not_to_be_checked()
        await expect(page.locator("#device-model")).to_be_disabled()
        await expect(prepare_pack).to_have_count(0)
        await device_switch.click()
        await expect(page.locator("#device-model")).to_be_enabled()
        if device.get("is_mobile"):
            await expect(prepare_pack).to_be_in_viewport(ratio=1)
        selector = page.locator("#device-model")
        assert await selector.locator("option").count() == 5
        await expect(selector).to_have_value("bergamot")
        await expect(page.get_by_role("button", name="받아서 사용")).to_be_visible()
        await selector.select_option("translategemma")
        await selector.select_option("lfm2")
        await selector.select_option("kanana")
        assert not downloads
        await prepare_pack.click()
        await expect(page.get_by_text("카카오 Kanana-2-o-1.3B 사용 중")).to_be_visible(timeout=160000)
        # Turning it off and on again reuses the downloaded model.
        await device_switch.click()
        await expect(page.locator("#device-model")).to_be_disabled()
        assert not await page.evaluate("JSON.parse(localStorage['transmeet-settings']).deviceTranslation")
        await device_switch.click()
        await expect(page.get_by_text("카카오 Kanana-2-o-1.3B 사용 중")).to_be_visible(timeout=30000)
        assert any("kanana-2-o-1.3b" in url for url in downloads)
        await page.get_by_role("button", name="설정 닫기", exact=True).click()
        # The language pack answers while typing, then the chosen model takes over.
        await ctx.route("https://huggingface.co/**", lambda r: r.abort())
        await input_ko.fill("금요일 오후에 가능합니다.")
        await expect(literal).to_have_value(re.compile(r"[Ff]riday"), timeout=60000)
        await input_ko.fill("목요일 오전에 가능합니다.")
        await expect(literal).to_have_value(re.compile("Thursday"), timeout=1500)
        instant = await literal.input_value()
        await expect(section.locator(".animate-spin")).to_have_count(0, timeout=40000)
        assert await literal.input_value() and packs
        print(name, "language pack:", instant, "| Kanana:", await literal.input_value(), flush=True)
        await open_settings()
        await selector.select_option("bergamot")
        await page.get_by_role("button", name="저장된 모델 사용").click()
        await expect(page.get_by_text("Mozilla 언어팩 사용 중")).to_be_visible(timeout=60000)
        assert packs and not any("en-ko" in url for url in packs)
        await page.get_by_role("button", name="설정 닫기", exact=True).click()
        # The small language pack keeps up with typing, even mid-composition.
        # While the newly chosen model opens, an answer from before the switch must not return.
        await input_ko.fill("월요일 오전에 가능합니다.")
        for _ in range(20):
            assert "tomorrow" not in await literal.input_value()
            await asyncio.sleep(.02)
        await expect(literal).to_have_value(re.compile("Monday"), timeout=30000)
        if chromium:
            await leave_composing("화요일 오후")
            await expect(literal).to_have_value(re.compile("Tuesday"), timeout=1500)
            await input_ko.blur()
        # Chrome's own translator is another instant engine; the browser owns its files.
        await open_settings()
        await selector.select_option("chrome")
        await expect(page.get_by_role("button", name="모델 삭제")).to_have_count(0)
        await prepare_pack.click()
        await expect(page.get_by_text("Chrome 내장 번역 (추천) 사용 중")).to_be_visible()
        await page.get_by_role("button", name="설정 닫기", exact=True).click()
        await input_ko.fill("목요일 오전")
        await expect(literal).to_have_value("ko-en: 목요일 오전", timeout=1500)
        await open_settings()
        await selector.select_option("bergamot")
        await page.get_by_role("button", name="저장된 모델 사용").click()
        await expect(page.get_by_text("Mozilla 언어팩 사용 중")).to_be_visible(timeout=60000)
        await page.get_by_role("button", name="설정 닫기", exact=True).click()
        # Only the AI button sends typed text to the server; a failure keeps what was shown.
        sent = "window.__recordingRequests.filter(r => r.action === 'translateMessage').length"
        await input_ko.fill("월요일 오후에 가능합니다.")
        await expect(literal).to_have_value(re.compile("Monday"), timeout=1500)
        count = await page.evaluate(sent)
        local_text = await literal.input_value()
        retranslate = section.get_by_role("button", name="AI로 다시 번역")
        server = section.get_by_role("textbox", name="AI 번역", exact=True)
        await retranslate.click()
        await translated(await translation_request("월요일 오후에 가능합니다."), "")
        await expect(section.get_by_label("다시 시도", exact=True)).to_be_visible()
        await expect(literal).to_have_value(local_text)
        await retranslate.click()
        await page.wait_for_function("count => " + sent + " === count + 2", arg=count)
        await translated(await translation_request("월요일 오후에 가능합니다."), "Monday afternoon works for me.")
        await expect(server).to_have_value("Monday afternoon works for me.")
        await expect(retranslate).to_be_disabled()
        await input_ko.fill("수요일에 가능합니다.")
        await expect(literal).to_have_value(re.compile("Wednesday"), timeout=1500)
        assert await page.evaluate(sent) == count + 2
        assert not await page.evaluate("window.__recordingRequests.some(r => r.intent)")
        # Subtitles and quick translation always use the server, even with device translation on.
        await page.get_by_role("button", name="빠른 번역", exact=True).click()
        await page.get_by_role("button", name="English → 한국어", exact=True).click()
        quick_input = page.get_by_label("번역할 내용")
        await check_focused_viewport(quick_input)
        await quick_input.fill("Thank you.")
        await page.get_by_role("button", name="번역하기", exact=True).click()
        await page.wait_for_function("""() => window.__recordingRequests.some(r =>
            r.action === 'translateMessage' && r.originalText === 'Thank you.')""")
        await page.get_by_role("button", name="빠른 번역 닫기").click()
        if chromium:
            await page.get_by_role("button", name="녹음 시작", exact=True).click()
            start = await page.wait_for_function("window.__recordingRequests.findLast(r => r.action === 'startRecording')")
            assert not (await start.json_value()).get("deviceTranslation")
        assert not saved
        assert not await page.evaluate("window.__recordingRequests.some(r => ['ttsRequest','qaRequest'].includes(r.action))")
        # A fresh worker can also use the cached language pack with its host blocked.
        await ctx.route("https://storage.googleapis.com/**", lambda r: r.abort())
        await page.goto(BASE + "/?meeting=m1")
        await expect(page.locator(".voice-translation")).not_to_have_count(0)
        await input_ko.fill("금요일 오후에 가능합니다.")
        await expect(literal).to_have_value(re.compile(r"[Ff]riday"), timeout=60000)
        # Typed text stays on the device; reply buttons still work alongside it.
        await page.wait_for_timeout(1000)
        assert not await page.evaluate("window.__recordingRequests.some(r => r.action === 'translateMessage' || r.intent)")
        await section.get_by_role("button", name="새 답변").click()
        await page.wait_for_timeout(600)
        local = await page.evaluate("window.__recordingRequests.findLast(r => r.action === 'prepareReply')")
        await emit({"type":"meeting_reply","messageId":local["messageId"],"phase":"done","choices":[choice]})
        await section.get_by_role("button", name=choice["ko"]).click()
        await expect(ai).to_have_value(choice["en"])
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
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
                ctx = await engine.launch_persistent_context(
                    profile_dir, **device, args=FAKE_MEDIA if engine is p.chromium else [])
                await scenario(ctx, device, profile or "Desktop Chromium")

if __name__ == "__main__":
    asyncio.run(main())
