"""Run against a local dev build configured as in meeting_controls_browser.py.
Meeting services are intercepted; model files are real, pinned Mozilla language packs.
"""
import asyncio
import json
import re
from urllib.parse import urlparse

from playwright.async_api import async_playwright, expect
from meeting_controls_browser import BASE, API, CLIENT_ID, SOCKET, token


async def scenario(browser, device, name):
    ctx = await browser.new_context(**device)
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
    errors, saved = [], []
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
        en = section.get_by_label("내가 말할 영어", exact=True)
        await expect(input_ko).to_be_visible()
        await expect(section.get_by_text("영어로 답하기", exact=True)).to_have_count(0)
        await expect(section.get_by_role("button", name=re.compile("AI.*추천"))).to_have_count(0)
        auto = await request("")
        await expect(section.get_by_role("group")).to_have_count(0)
        await check_focused_viewport(input_ko)
        assert auto["utterance"] == msg["originalText"]
        choice = {"ko": "시간대 묻기", "en": "What time on Friday works for you?"}
        await emit({"type":"meeting_reply", "messageId":auto["messageId"], "phase":"done", "choices":[choice]})
        await section.get_by_role("button", name=choice["ko"]).click()
        await expect(en).to_have_value(choice["en"])
        await section.get_by_role("button", name="새 답변").click()
        await input_ko.fill("오전 불가")
        old = await request("오전 불가")
        await input_ko.fill("오후 가능")
        await input_ko.press("Enter")
        latest = await request("오후 가능")
        assert latest["messageId"] != old["messageId"]
        await emit({"type":"meeting_reply","messageId":latest["messageId"],"phase":"partial","text":"The afternoon"})
        await expect(en).to_have_value("The afternoon")
        await emit({"type":"meeting_reply","messageId":old["messageId"],"phase":"done","text":"An obsolete reply"})
        await expect(en).to_have_value("The afternoon")
        await emit({"type":"meeting_reply","messageId":latest["messageId"],"phase":"done","text":"The afternoon works."})
        await check_focused_viewport(en)
        await en.fill("Friday afternoon works.")
        await expect(en).to_have_value("Friday afternoon works.")

        await open_settings()
        prepare_pack = page.get_by_role("button", name="언어팩 준비하고 사용")
        if device.get("is_mobile"):
            await expect(prepare_pack).to_be_in_viewport(ratio=1)
        await prepare_pack.click()
        await expect(page.get_by_role("button", name="기기 번역 끄기")).to_be_visible(timeout=160000)
        await page.get_by_role("button", name="설정 닫기", exact=True).click()
        await section.get_by_role("button", name="새 답변").click()
        await expect(section.get_by_role("group")).to_have_count(0)
        # Block the model host while keeping the app origin available on HTTPS deployments.
        await ctx.route("https://storage.googleapis.com/**", lambda r: r.abort())
        count = await page.evaluate("window.__recordingRequests.filter(r => r.action === 'prepareReply').length")
        await input_ko.fill("금요일 오후에 가능합니다.")
        await expect(en).to_have_value(re.compile(r"[Ff]riday"))
        assert count == await page.evaluate("window.__recordingRequests.filter(r => r.action === 'prepareReply').length")
        await page.get_by_role("button", name="빠른 번역", exact=True).click()
        await page.get_by_role("button", name="English → 한국어", exact=True).click()
        if device.get("is_mobile"):
            await expect(page.get_by_role("button", name="번역하기", exact=True)).to_be_in_viewport(ratio=1)
        quick_input = page.get_by_label("번역할 내용")
        await check_focused_viewport(quick_input)
        await quick_input.fill("Thank you.")
        await page.get_by_role("button", name="번역하기", exact=True).click()
        await expect(page.get_by_role("dialog").get_by_role("button", name="음성 재생")).to_be_visible()
        await expect(page.get_by_role("dialog").get_by_text(re.compile("감사|고마"))).not_to_have_count(0)
        await page.get_by_role("button", name="빠른 번역 닫기").click()
        event = {"type":"subtitle_stream", "messageId":"device-1", "speaker":"speaker1",
                 "originalText":"Thank you.", "detectedLanguage":"en", "targetLanguage":"ko",
                 "translationEngine":"device", "timestamp":"2026-10-28T01:04:00Z"}
        await emit({**event, "phase":"stt"})
        await emit({**event, "phase":"done","translatedText":""})
        await expect(page.locator(".voice-translation").last).to_contain_text(re.compile("감사|고마"))
        for _ in range(40):
            if saved: break
            await asyncio.sleep(.05)
        assert saved and saved[-1]["id"] == "device-1" and saved[-1]["text"]
        assert not await page.evaluate("window.__recordingRequests.some(r => ['ttsRequest','translateMessage','qaRequest'].includes(r.action))")
        # A fresh worker can also use the cached language pack with its host blocked.
        await page.reload()
        await input_ko.fill("금요일 오후에 가능합니다.")
        await expect(en).to_have_value(re.compile(r"[Ff]riday"), timeout=20000)
        assert not await page.evaluate("window.__recordingRequests.some(r => r.action === 'prepareReply')")
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        # The empty local composer takes exactly one input row plus its border and padding.
        await section.get_by_role("button", name="새 답변").click()
        spare_height = await input_ko.evaluate("""field => {
            const panel = field.closest('section'), style = getComputedStyle(panel);
            return panel.offsetHeight - field.offsetHeight - parseFloat(style.paddingTop)
                   - parseFloat(style.paddingBottom) - parseFloat(style.borderTopWidth);
        }""")
        assert abs(spare_height) <= 1, spare_height
        await page.goto(BASE + "/?meeting=m1")
        await open_settings()
        toggle = page.get_by_role("switch", name="이 회의의 AI 답변 추천")
        await expect(toggle).not_to_be_checked()
        await toggle.click()
        await expect(toggle).to_be_checked()
        await page.get_by_role("button", name="설정 닫기").click()
        candidate_request = await request("")
        assert candidate_request["utterance"] == msg["originalText"]
        await emit({"type":"meeting_reply", "messageId":candidate_request["messageId"], "phase":"done", "choices":[choice]})
        await section.get_by_role("button", name=choice["ko"]).click()
        await expect(en).to_have_value(choice["en"])
        await expect(section.get_by_text("내가 말할 영어", exact=True)).to_have_count(0)
        await open_settings()
        await toggle.click()
        await expect(toggle).not_to_be_checked()
        await page.get_by_role("button", name="설정 닫기").click()
        assert not errors, errors
        print(name, "passed", flush=True)
    except Exception:
        print(name, "browser errors:", errors, flush=True)
        raise
    finally:
        await ctx.close()


async def main():
    async with async_playwright() as p:
        for engine, profile in [(p.chromium, None), (p.chromium, "Pixel 7"), (p.webkit, "iPhone 13")]:
            browser = await engine.launch()
            try:
                device = dict(p.devices[profile]) if profile else {"viewport":{"width":1366,"height":850}}
                device.pop("default_browser_type", None)
                await scenario(browser, device, profile or "Desktop Chromium")
            finally:
                await browser.close()

if __name__ == "__main__":
    asyncio.run(main())
