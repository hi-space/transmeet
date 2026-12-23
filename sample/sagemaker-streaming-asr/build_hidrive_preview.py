#!/usr/bin/env python3
"""Create a static, self-contained guide for Hi Drive's HTML sandbox."""
import base64
import hashlib
from pathlib import Path
import re

from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parent


def build_preview():
    source = ROOT / "index.html"
    soup = BeautifulSoup(source.read_text(encoding="utf-8"), "html.parser")
    original_codes = {
        node["id"]: node.get_text() for node in soup.select("code[data-code-sha256]")
    }
    for selector in (
        "script", "link", ".sidebar", ".nav-scrim", ".topbar", ".page-outline",
        ".search-dialog", ".toast", "noscript", ".skip-link", ".hero-actions",
        ".mode-tabs", "button", ".diagram-source", ".back-top",
    ):
        for node in soup.select(selector):
            node.decompose()
    for node in soup.select("[hidden]"):
        del node["hidden"]
    for node in soup.select("details"):
        node["open"] = ""
    for node in soup.select("[role=tabpanel]"):
        node.attrs.pop("role", None)
        node.attrs.pop("aria-labelledby", None)
    for anchor in soup.select("a[href]"):
        href = anchor["href"]
        if href.startswith("#") and href != "#main":
            page, _, section = href[1:].partition("/")
            anchor["href"] = f"#{page}-{section}" if section else f"#page-{page}"
        elif not href.startswith(("#", "https://", "http://")):
            anchor.attrs.pop("href", None)
            anchor.attrs.pop("target", None)
            anchor["title"] = f"원본 폴더의 파일: {href}"
    embedded = 0
    for image in soup.select("img[src]"):
        path = (ROOT / image["src"]).resolve()
        if not path.is_relative_to(ROOT) or not path.is_file():
            raise ValueError(f"Image must exist inside the guide folder: {image['src']}")
        mime = {".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg"}.get(path.suffix)
        if not mime:
            raise ValueError(f"Unsupported image type: {path.suffix}")
        image["src"] = f"data:{mime};base64," + base64.b64encode(path.read_bytes()).decode()
        image["loading"] = "eager"
        embedded += 1
    css = (ROOT / "guide-assets/guide.css").read_text(encoding="utf-8")
    css = re.sub(r"@font-face\s*\{[^}]*\}", "", css)
    css += """
/* Static preview: no scripting, external fonts, or hidden model pages. */
html{scroll-behavior:auto}
body{font-family:"Noto Sans KR","Malgun Gothic",sans-serif!important}
.workspace{margin-left:0!important}
.page-layout,.page-layout.has-outline{display:block!important;max-width:1100px;padding:28px 24px 0}
.guide-page{display:block!important;animation:none!important}
.document-page{max-width:none;margin-top:42px;padding-top:30px;border-top:2px solid #dce2d7}
.document-header h1{font-size:36px}
.hero-copy h1{font-family:"Noto Serif KR","Malgun Gothic",serif}
.waveform i{animation:none!important}
.code-block pre{max-height:none!important}
.document-footer{display:none}
.preview-notice{max-width:1052px;margin:24px auto 0;padding:20px 24px;background:#edf2e7;border:1px solid #cfdbc6;border-radius:6px;color:#23463d}
.preview-notice strong{display:block;font-size:16px;margin-bottom:6px}
.preview-notice p{font-size:13px;line-height:1.9;margin:0}
@media(max-width:760px){.preview-notice{margin:15px}.page-layout{padding:20px 18px 0}.document-header h1{font-size:31px}}
"""
    style = soup.new_tag("style")
    style.string = css
    soup.head.append(style)
    soup.title.string = "Streaming ASR — Hi Drive 정적 미리보기"
    notice = soup.new_tag("header", attrs={"class": "preview-notice"})
    title = soup.new_tag("strong")
    title.string = "Hi Drive 미리보기 · 전체 문서"
    description = soup.new_tag("p")
    description.string = (
        "그림과 스타일을 파일 안에 포함했습니다. 검색·모델 탭·복사 버튼 대신 "
        "모든 문서를 한 페이지에 표시합니다. 코드는 직접 선택해 복사할 수 있습니다."
    )
    notice.extend([title, description])
    soup.body.insert(0, notice)
    for node in soup.select("code[data-code-sha256]"):
        text = node.get_text()
        if original_codes[node["id"]] != text:
            raise ValueError(f"Code changed during conversion: {node['id']}")
        if hashlib.sha256(text.encode()).hexdigest() != node["data-code-sha256"]:
            raise ValueError(f"Code checksum mismatch: {node['id']}")
    output = ROOT / "hi-drive-preview.html"
    output.write_text(str(soup), encoding="utf-8")
    print(f"Built {output.name}: {embedded} embedded charts, {len(original_codes)} unchanged code blocks")


if __name__ == "__main__":
    build_preview()
