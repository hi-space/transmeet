"""Exercise copy actions with real browser clipboards and mocked meeting data.

Run against a dev server with NEXT_PUBLIC_API_ENDPOINT=<base>/__ui_api,
NEXT_PUBLIC_WS_ENDPOINT= and empty Cognito settings:
TRANSMEET_TEST_URL=http://127.0.0.1:3177 python tests/clipboard_browser.py
"""

import asyncio
import json
import os
import subprocess
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright, expect

BASE = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3177").rstrip("/")
ROOT = Path(__file__).resolve().parents[1]
# 정적 빌드에서는 서비스 워커가 가짜 API 를 우회한다. 없는 것처럼 만들면 앱이 등록을 건너뛴다.
NO_SERVICE_WORKER = "delete Navigator.prototype.serviceWorker"

SUMMARY = """## 결정 사항
- **다음 주 출시** 확정
- [출시 문서](https://example.com/release) 확인

> 결제 오류부터 해결

| 담당 | 작업 |
| --- | --- |
| 민수 | **결제 검증** |

```js
const release = true;
```
"""
PAGE_HTML = """<!doctype html><html><head><meta charset="utf-8"><style>body {color: red}</style></head>
<body><main><h1>제품 출시 회의</h1><nav class="toc">목차는 복사하지 않음</nav>
<h2>결정 사항</h2><ul><li><strong>다음 주 출시</strong> 확정</li></ul>
<p><a href="https://example.com/release">출시 문서</a> 확인</p>
<table><caption>출시 작업</caption><thead><tr><th>담당</th><th>작업</th></tr></thead>
<tbody><tr><td>민수</td><td><strong>결제 검증</strong><p>승인 | 보류</p></td></tr></tbody></table>
<figure><svg><title>출시 흐름</title><desc>검증 후 출시</desc></svg></figure>
<p>Before<br>After</p><p>Type **literal** and _draft_ exactly.</p>
<p>Write [x](y) literally.</p><p><code>echo `date`</code></p>
<pre><code>```md
example
```
</code></pre>
<blockquote><span class="spk">Alice</span>Translation<span class="orig">Original</span></blockquote>
<ol start="10"><li>상위 작업<ul><li>하위 작업</li></ul>이후 확인</li></ol>
<section id="diagram"><h2>구성도</h2><figure><svg><title>구성도</title><text>노드 A</text><text>노드 B</text></svg>
<ul class="legend"><li>새로 추가</li></ul><figcaption>구성도</figcaption></figure></section>
<figure><svg class="ov-wide"><title>검토 흐름</title></svg>
<svg class="ov-tall"><title>검토 흐름</title><desc>검토 후 승인합니다.</desc></svg></figure>
</main></body></html>"""
MEETING = {
    "meetingId": "copy-meeting",
    "title": "제품 출시 회의",
    "createdAt": "2026-10-28T10:00:00Z",
    "messageCount": 3,
    "messages": [
        {"id": "voice-1", "speaker": "speaker1", "originalText": "다음 주에 출시합니다.",
         "translatedText": "We launch next week.", "timestamp": "2026-10-28T10:01:00Z"},
        {"id": "voice-2", "speaker": "speaker3", "originalText": "결제 검증을 맡겠습니다.",
         "translatedText": "I will verify payments.", "timestamp": "2026-10-28T10:02:00Z"},
        {"id": "note-1", "speaker": "me", "originalText": "별도 메모입니다.",
         "translatedText": "", "timestamp": "2026-10-28T10:03:00Z"},
    ],
    "summary": SUMMARY,
    "page": {
        "pageId": "copy-page", "url": BASE + "/p/copy-page/brief", "fullUrl": BASE + "/p/copy-page/",
        "generatedAt": "2026-10-28T10:04:00Z", "title": "제품 출시 회의",
    },
}


async def clipboard(page):
    return await page.evaluate("""async () => {
      const items = await navigator.clipboard.read();
      const result = {};
      for (const item of items) for (const type of item.types)
        result[type] = await (await item.getType(type)).text();
      return result;
    }""")


async def open_rendered_markdown(context, markdown):
    # Paste into the same Markdown renderer used by the app to check what a reader actually sees.
    html = subprocess.check_output(["node", "--input-type=module", "-e", """
      import {text} from 'node:stream/consumers'
      import React from 'react'
      import {renderToStaticMarkup} from 'react-dom/server'
      import Markdown from 'react-markdown'
      import gfm from 'remark-gfm'
      console.log(renderToStaticMarkup(React.createElement(Markdown, {remarkPlugins: [gfm]},
        await text(process.stdin))))
    """], input=markdown, text=True, cwd=ROOT)
    rendered = await context.new_page()
    await rendered.set_content(html)
    return rendered


async def main():
    async with async_playwright() as pw:
        browser = await pw.chromium.launch()
        context = await browser.new_context(
            viewport={"width": 1280, "height": 900},
            permissions=["clipboard-read", "clipboard-write"],
        )
        await context.add_init_script(NO_SERVICE_WORKER)
        await context.add_init_script("""
          if (window === window.top) {
          localStorage.setItem('transmeet-settings', JSON.stringify({
            autoSummarizeMessageCount: 0, ttsAutoPlay: false
          }));
          const NativeWebSocket = window.WebSocket;
          window.WebSocket = class {
            static OPEN = 1; static CLOSED = 3; static CONNECTING = 0;
            readyState = 0;
            constructor(url, protocols) {
              if (!url.includes('/__ui_ws')) return new NativeWebSocket(url, protocols);
              setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0);
            }
            send() {}
            close() { this.readyState = 3; this.onclose?.({code: 1000}); }
          };
          }
        """)
        page = await context.new_page()
        errors = []
        requests = []
        page.on("pageerror", lambda error: errors.append(str(error)))

        async def route_api(route):
            method = route.request.method
            path = urlparse(route.request.url).path.removeprefix("/__ui_api")
            requests.append(f"{method} {path}")
            if method == "GET" and path == "/meetings":
                result = [{k: v for k, v in MEETING.items() if k != "messages"}]
            elif method == "GET" and path == "/me/summary-templates":
                result = {"templates": []}
            elif method == "GET" and path.endswith("/notion/schedule"):
                result = {"connected": False}
            elif method == "GET" and path == "/meetings/copy-meeting":
                result = MEETING
            elif method == "GET" and path == "/meetings/copy-meeting/messages":
                result = {"messages": MEETING["messages"]}
            elif method == "POST" and path == "/meetings":
                result = {"meetingId": "empty", "title": "빈 회의", "createdAt": MEETING["createdAt"],
                          "messageCount": 0, "messages": []}
            elif method == "DELETE":
                await route.fulfill(status=204)
                return
            else:
                raise AssertionError(f"Unexpected API request: {method} {path}")
            await route.fulfill(content_type="application/json", body=json.dumps(result))

        await page.route("**/__ui_api/**", route_api)
        allow_page_body = asyncio.Event()
        full_html = PAGE_HTML

        async def full_page(route):
            await allow_page_body.wait()
            await route.fulfill(content_type="text/html", body=full_html)

        await page.route("**/p/copy-page/", full_page)
        # 링크 복사는 미리보기 주소, 마크다운 복사는 전체 내용(fullUrl)을 쓴다.
        await page.route("**/p/copy-page/brief", lambda route: route.fulfill(
            content_type="text/html", body="<!doctype html><p>간결판 미리보기</p>"))
        try:
            await page.goto(BASE + "/?meeting=copy-meeting", wait_until="domcontentloaded")
            await page.get_by_role("navigation", name="회의 기록").get_by_text(
                MEETING["title"], exact=True).click()
            voice = page.get_by_role("tabpanel", name="대화", exact=True)
            summary = page.get_by_role("tabpanel", name="요약", exact=True)
            await expect(voice).to_contain_text("다음 주에 출시합니다.")
            await expect(voice.get_by_role("button", name="대화 복사", exact=True)).to_be_visible()
            await expect(summary.get_by_role("button", name="대화 복사", exact=True)).to_have_count(0)
            await page.screenshot(path="/tmp/transmeet-copy-desktop.png")
            await voice.get_by_role("button", name="대화 복사", exact=True).click()
            await expect(voice.get_by_role("button", name="복사됨", exact=True)).to_be_visible()
            transcript = (await clipboard(page))["text/plain"]
            assert "제품 출시 회의" in transcript and "다음 주에 출시합니다." in transcript
            assert "결제 검증을 맡겠습니다." in transcript and "별도 메모입니다." not in transcript

            await summary.get_by_role("button", name="요약 복사", exact=True).click()
            await expect(summary.get_by_role("button", name="복사됨", exact=True)).to_be_visible()
            copied = await clipboard(page)
            assert copied["text/plain"] == SUMMARY.strip()
            assert "text/html" not in copied
            await expect(summary.get_by_role("button", name="마크다운 복사", exact=True)).to_have_count(0)
            await expect(summary.get_by_role("button", name="요약 재생성")).to_have_text("요약 재생성")

            tools = page.get_by_role("tablist", name="회의 도구")
            await tools.get_by_role("tab", name="회의록", exact=True).click()
            meeting_page = page.get_by_role("tabpanel", name="회의록", exact=True)
            await expect(meeting_page.locator("iframe")).to_have_attribute("src", MEETING["page"]["url"])
            await expect(meeting_page.get_by_role("button", name="서식 복사", exact=True)).to_have_count(0)
            await expect(meeting_page.get_by_role("button", name="공유", exact=True)).to_be_visible()
            await expect(meeting_page.get_by_role("button", name="준비 중…")).to_be_disabled()
            await meeting_page.get_by_role("button", name="링크 복사", exact=True).click()
            await expect(meeting_page.get_by_role("button", name="복사됨", exact=True)).to_be_visible()
            assert (await clipboard(page))["text/plain"] == MEETING["page"]["url"]

            allow_page_body.set()
            copy_content = meeting_page.get_by_role("button", name="내용 복사하기", exact=True)
            await copy_content.click()
            markdown = (await clipboard(page))["text/plain"]
            assert "## 결정 사항" in markdown and "간결판 미리보기" not in markdown
            pasted = await open_rendered_markdown(context, markdown)
            await expect(pasted.locator("table tr").last.locator("td")).to_have_text(["민수", "결제 검증 승인 | 보류"])
            await expect(pasted.get_by_text("출시 작업", exact=True)).to_be_visible()
            await expect(pasted.locator("p").get_by_text("Type **literal** and _draft_ exactly.", exact=True)).to_be_visible()
            await expect(pasted.get_by_text("Write [x](y) literally.", exact=True)).to_be_visible()
            await expect(pasted.locator("pre code")).to_have_text("```md\nexample\n```\n")
            await expect(pasted.locator("p > code")).to_have_text("echo `date`")
            await expect(pasted.locator("blockquote br")).to_have_count(1)
            await expect(pasted.locator('ol[start="10"] > li > ul > li')).to_have_text("하위 작업")
            await expect(pasted.get_by_role("link", name="원본 그림 보기")).to_have_attribute(
                "href", MEETING["page"]["fullUrl"] + "#diagram")
            assert "노드 A" not in markdown and "새로 추가" not in markdown
            assert markdown.count("구성도") == 1 and markdown.count("검토 흐름") == 1
            assert markdown.count("검토 후 승인합니다.") == 1
            await pasted.close()
            await page.bring_to_front()
            await page.set_viewport_size({"width": 390, "height": 844})
            mobile_tabs = page.get_by_role("tablist", name="회의 화면")
            await mobile_tabs.get_by_role("tab", name="회의록", exact=True).click()
            await expect(meeting_page.get_by_role("button", name="링크 복사", exact=True)).to_be_visible()
            await expect(copy_content).to_have_text("내용 복사하기")
            await expect(copy_content.locator("svg")).to_be_visible()
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            await page.screenshot(path="/tmp/transmeet-copy-page-mobile.png")
            await page.set_viewport_size({"width": 320, "height": 740})
            await mobile_tabs.get_by_role("tab", name="요약", exact=True).click()
            await expect(summary.get_by_text("요약 재생성", exact=True)).to_be_visible()
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            await page.set_viewport_size({"width": 1280, "height": 900})
            await tools.get_by_role("tab", name="요약", exact=True).click()

            # When the async Clipboard API is denied, the legacy path still copies Markdown.
            await page.evaluate("""() => {
              navigator.clipboard.writeText = async () => { throw new Error('Clipboard blocked') };
            }""")
            await summary.get_by_role("button", name="요약 복사", exact=True).click()
            await expect(summary.get_by_role("button", name="복사됨", exact=True)).to_be_visible()
            assert (await clipboard(page))["text/plain"] == SUMMARY.strip()

            # Clipboard denial must show a failure rather than claiming a successful copy.
            await page.evaluate("document.execCommand = () => false")
            await expect(summary.get_by_role("button", name="요약 복사", exact=True)).to_be_visible()
            await summary.get_by_role("button", name="요약 복사", exact=True).click()
            await expect(summary.get_by_role("button", name="복사 실패", exact=True)).to_be_visible()

            await page.set_viewport_size({"width": 390, "height": 844})
            await page.get_by_role("tablist", name="회의 화면").get_by_role(
                "tab", name="대화", exact=True).click()
            await expect(voice.get_by_role("button", name="대화 복사", exact=True)).to_be_visible()
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            await page.screenshot(path="/tmp/transmeet-copy-mobile.png")
            await page.set_viewport_size({"width": 320, "height": 740})
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            assert await voice.locator(".ui-panel-header").evaluate(
                "el => el.scrollWidth <= el.clientWidth")
            MEETING["summary"] = "```\n    x = 1\n```"
            full_html = (ROOT / "page-previews/staged-v5/단계별-5차.html").read_text()
            await page.set_viewport_size({"width": 1280, "height": 900})
            await page.reload(wait_until="domcontentloaded")
            await page.get_by_role("navigation", name="회의 기록").get_by_text(
                MEETING["title"], exact=True).click()
            await summary.get_by_role("button", name="요약 복사", exact=True).click()
            await expect(summary.get_by_role("button", name="복사됨", exact=True)).to_be_visible()
            assert (await clipboard(page))["text/plain"] == MEETING["summary"]
            await tools.get_by_role("tab", name="회의록", exact=True).click()
            await copy_content.click()
            markdown = (await clipboard(page))["text/plain"]
            pasted = await open_rendered_markdown(context, markdown)
            await expect(pasted.get_by_role("heading", name="전체 구조", level=3)).to_have_count(1)
            await expect(pasted.get_by_role("heading", name="① Jetson Xavier는 VCU 담당", level=4)).to_have_count(1)
            await expect(pasted.locator("h4 + ul").first).to_contain_text("Jetson Thor의 제어 명령 수신")
            await expect(pasted.get_by_role("heading", name="Jetson Xavier는 VCU, Jetson Thor는 상위 연산 담당", level=3)).to_have_count(1)
            assert "**소요**: 1시간 50분" in markdown and "2026-07-27 10:33–12:24" in markdown
            assert "RJ45 이더넷으로 연결되고" in markdown and "왼쪽 열은 Vision 60에 탑재되는 장치입니다" in markdown
            assert "**Jetson Xavier는 VCU, Jetson Thor는 상위 연산** 일반적인" in markdown
            assert all(text not in markdown for text in ("- 미확인·위험", "- 조건부 제안", "위에서 아래로 보여주는 그림", "주제 제목을 누르면"))
            await pasted.close()
            assert not errors, errors
            print(json.dumps({"passed": True, "runtimeErrors": errors}))
        except Exception:
            print(json.dumps({
                "requests": requests, "runtimeErrors": errors,
                "body": (await page.locator("body").inner_text())[:2000],
            }, ensure_ascii=False))
            raise
        finally:
            await context.close()
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
