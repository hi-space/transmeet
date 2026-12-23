#!/usr/bin/env python3
"""Build the offline HTML guide from the original Markdown files."""
import argparse
import hashlib
import html
import json
import math
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import unquote, urlsplit

from markdown_it import MarkdownIt
from pygments import highlight
from pygments.formatters import HtmlFormatter
from pygments.lexers import TextLexer, get_lexer_by_name
from pygments.util import ClassNotFound

ROOT = Path(__file__).resolve().parent
ASSETS = ROOT / "guide-assets"
PAGES = {
    "home": dict(source="README.md", label="둘러보기", title="패키지 구성과 시작하기", description="세 가지 모델을 배포하고 첫 스트리밍 응답을 받기까지.", kicker="PACKAGE NOTES", tags=[]),
    "qwen": dict(source="qwen/README.md", label="Qwen3-ASR", title="Qwen3-ASR", description="공식 vLLM 스트리밍 API로 연속 음성을 인식합니다. 이미지 준비부터 첫 오디오 전송까지 순서대로 따라가세요.", kicker="MODEL GUIDE / 01", tags=["1.7B", "서울 · ap-northeast-2", "ml.g6.2xlarge", "Warm / On-demand"]),
    "whisper": dict(source="whisper/README.md", label="Whisper", title="Whisper", description="누적 발화를 다시 인식해 부분 자막을 갱신합니다. large-v3-turbo 컨테이너를 직접 빌드하고 배포합니다.", kicker="MODEL GUIDE / 02", tags=["large-v3-turbo", "버지니아 북부 · us-east-1", "ml.g5.2xlarge", "Warm / On-demand"]),
    "nemotron": dict(source="nemotron/README.md", label="Nemotron", title="Nemotron", description="음성 특징과 디코더 캐시를 이어 사용하는 스트리밍 모델입니다. 발화별 상태와 마지막 오디오까지 처리합니다.", kicker="MODEL GUIDE / 03", tags=["3.5 ASR · 0.6B", "서울 · ap-northeast-2", "ml.g5.xlarge", "Warm / On-demand"]),
    "on-demand": dict(source="ON_DEMAND.md", label="필요할 때만 기동", title="필요할 때만 기동하기", description="대기 중에는 GPU 엔드포인트를 두지 않고, 호출할 때 생성합니다. 엔드포인트 생성·삭제 방식과 네이티브 자동 스케일링의 차이를 확인하세요.", kicker="OPERATIONS / ON-DEMAND", tags=["엔드포인트 생성·삭제", "단일 사용자 실습", "기동 대기 포함"]),
    "verification": dict(source="VERIFICATION.md", label="검증 기록", title="검증 기록", description="무엇을 확인했고, 무엇은 실제 AWS 배포로 확인해야 하는지 구분합니다. 로컬 검증 결과와 재현 명령을 살펴보세요.", kicker="QUALITY / VERIFICATION", tags=["173개 로컬 테스트", "실제 AWS 배포 별도 확인"]),
}
ICONS = {
    "SEARCH_ICON": '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/>',
    "HOME_ICON": '<path d="m3 10 9-7 9 7v10H3z"/><path d="M9 20v-7h6v7"/>',
    "POWER_ICON": '<path d="M12 2v9"/><path d="M6.2 5.8a9 9 0 1 0 11.6 0"/>',
    "CHECK_ICON": '<path d="m5 12 4.5 4.5L19 7"/>',
    "ARROW_ICON": '<path d="M4 12h15m-6-6 6 6-6 6"/>',
    "DIAGONAL_ICON": '<path d="M6 18 18 6M6 6h12v12"/>',
    "DOWN_ICON": '<path d="M12 4v16m-5-5 5 5 5-5"/>',
    "MENU_ICON": '<path d="M4 6h16M4 12h16M4 18h16"/>',
    "EXTERNAL_ICON": '<path d="M14 3h7v7m0-7L10 14M10 4H4v16h16v-6"/>',
    "PRINT_ICON": '<path d="M6 9V3h12v6M6 17H3V9h18v8h-3M6 14h12v7H6z"/><path d="M17 12h1"/>',
    "CLOSE_ICON": '<path d="m6 6 12 12M6 18 18 6"/>',
    "COPY_ICON": '<rect x="8" y="8" width="12" height="13" rx="1.5"/><path d="M16 8V3H3v13h5"/>',
    "MARK": '<path d="M3 10v4m4-8v12m5-16v20m5-16v12m4-8v4" stroke-width="2.4"/>',
}


def icon(name):
    return f'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{ICONS[name]}</svg>'


def read_markdown(path):
    text = path.read_text(encoding="utf-8")
    if text.startswith("---\n"):
        text = text.split("\n---\n", 1)[1]
    return re.sub(r"^# [^\n]+\n", "", text.lstrip(), count=1)


def diagram_key(source):
    return hashlib.sha256(source.strip().encode()).hexdigest()[:16]


class GuideBuilder:
    def __init__(self):
        self.md = MarkdownIt("commonmark", {"html": False}).enable("table")
        self.md.renderer.rules["fence"] = self.fence
        self.md.renderer.rules["link_open"] = self.link_open
        self.md.renderer.rules["table_open"] = lambda *_: '<div class="table-wrap"><table>\n'
        self.md.renderer.rules["table_close"] = lambda *_: "</table></div>\n"
        self.search = []
        self.pages = {}
        self.code_manifest = []
        self.diagrams = {}

    def link_open(self, tokens, index, options, env):
        token = tokens[index]
        href = token.attrGet("href") or ""
        parsed = urlsplit(href)
        if parsed.scheme in ("https", "http"):
            token.attrSet("target", "_blank")
            token.attrSet("rel", "noopener noreferrer")
        elif not parsed.scheme and parsed.path:
            target = ((ROOT / env["source"]).parent / unquote(parsed.path)).resolve()
            if target.is_relative_to(ROOT):
                relative = target.relative_to(ROOT).as_posix()
                page = next((key for key, value in PAGES.items() if value["source"] == relative), None)
                if relative == "index.html":
                    page = "home"
                token.attrSet("href", f"#{page}" if page else relative + ("/" if target.is_dir() else ""))
        return self.md.renderer.renderToken(tokens, index, options, env)

    def fence(self, tokens, index, options, env):
        token = tokens[index]
        language = token.info.strip().split()[0] if token.info.strip() else "text"
        source = token.content
        if language == "mermaid":
            key = diagram_key(source)
            self.diagrams[key] = source
            image = f"guide-assets/diagrams/{key}.png"
            caption = "요청과 응답의 흐름" if source.lstrip().startswith("sequenceDiagram") else "배포와 처리 흐름"
            layout = " tall" if source.lstrip().startswith(("flowchart TD", "flowchart TB")) else ""
            return (
                f'<figure class="diagram{layout}"><img src="{image}" alt="{html.escape(caption)}" loading="lazy">'
                f'<figcaption>{caption} · <a href="{image}" target="_blank" rel="noopener">원본 크기로 보기</a></figcaption><details class="diagram-source"><summary>다이어그램 원문 보기</summary>'
                f'<pre>{html.escape(source)}</pre></details></figure>\n'
            )
        env["code_count"] += 1
        identity = f'{env["page"]}-code-{env["code_count"]}'
        try:
            lexer = get_lexer_by_name("json" if language == "jsonl" else language, stripnl=False, ensurenl=False)
        except ClassNotFound:
            lexer = TextLexer(stripnl=False, ensurenl=False)
        rendered = highlight(source, lexer, HtmlFormatter(nowrap=True))
        digest = hashlib.sha256(source.encode()).hexdigest()
        self.code_manifest.append({"id": identity, "source": env["source"], "language": language, "sha256": digest, "text": source})
        return (
            f'<figure class="code-block"><figcaption class="code-toolbar"><span class="code-language">{html.escape(language)}</span>'
            f'<button class="copy-code" data-copy="{identity}" aria-label="{html.escape(language)} 코드 복사">{icon("COPY_ICON")}<span>복사</span></button>'
            f'</figcaption><pre tabindex="0" aria-label="{html.escape(language)} 코드"><code id="{identity}" data-code-sha256="{digest}">{rendered}</code></pre></figure>\n'
        )

    def render_document(self, page, metadata):
        source = read_markdown(ROOT / metadata["source"])
        tokens = self.md.parse(source)
        headings = []
        current = {"page": page, "pageLabel": metadata["label"], "title": metadata["title"], "route": f"#{page}", "pieces": []}
        sections = []
        for index, token in enumerate(tokens):
            if token.type == "heading_open":
                if current["pieces"]:
                    sections.append(current)
                key = f"section-{len(headings) + 1}"
                title = tokens[index + 1].content
                level = int(token.tag[1])
                identity = f"{page}-{key}"
                token.attrSet("id", identity)
                headings.append({"key": key, "id": identity, "title": title, "level": level})
                current = {"page": page, "pageLabel": metadata["label"], "title": title, "route": f"#{page}/{key}", "pieces": []}
                if level >= 3:
                    token.tag = f"h{level - 1}"
                    if level >= 4:
                        token.attrSet("class", "subheading")
                    if tokens[index + 2].type == "heading_close":
                        tokens[index + 2].tag = token.tag
            if token.type in ("inline", "fence"):
                current["pieces"].append(token.content)
        if current["pieces"]:
            sections.append(current)
        for section in sections:
            section["text"] = re.sub(r"\s+", " ", " ".join(section.pop("pieces"))).strip()
            self.search.append(section)
        self.pages[page] = {**metadata, "headings": headings}
        return self.md.renderer.render(tokens, self.md.options, {"source": metadata["source"], "page": page, "code_count": 0})

    def build(self):
        bodies = {page: self.render_document(page, metadata) for page, metadata in PAGES.items()}
        documents = []
        for page, metadata in PAGES.items():
            if page == "home":
                continue
            tags = "".join(f'<span class="{"accent-tag" if "On-demand" in tag or "생성" in tag else ""}">{html.escape(tag)}</span>' for tag in metadata["tags"])
            documents.append(
                f'<article class="guide-page document-page" id="page-{page}" data-page="{page}" hidden>'
                f'<header class="document-header"><div class="eyebrow">{metadata["kicker"]}</div>'
                f'<h1>{html.escape(metadata["title"])}</h1><p class="document-description">{html.escape(metadata["description"])}</p>'
                f'<div class="document-tags">{tags}</div></header><div class="doc-content">{bodies[page]}</div>'
                f'<footer class="document-footer"><a href="{metadata["source"]}">원본 Markdown 보기 {icon("EXTERNAL_ICON")}</a>'
                f'<a href="#home">가이드 둘러보기 {icon("ARROW_ICON")}</a></footer></article>'
            )
        waveform = []
        for i in range(51):
            strength = (math.sin(i * 0.8) ** 2 * 0.6 + math.sin(i * 0.37 + 1) ** 2 * 0.4)
            envelope = math.sin(math.pi * (i + 3) / 57) ** 0.7
            height = 8 + strength * envelope * 57
            waveform.append(f'<i style="--bar:{height:.1f}px;--opacity:{0.48 + strength * 0.5:.2f};--delay:{i * -0.07:.2f}s"></i>')
        substitutions = {
            **{name: icon(name) for name in ICONS},
            "OVERVIEW_CONTENT": bodies["home"],
            "DOCUMENT_PAGES": "\n".join(documents),
            "WAVEFORM": "".join(waveform),
            "GUIDE_DATA": json.dumps({"pages": self.pages, "search": self.search}, ensure_ascii=False).replace("<", "\\u003c"),
        }
        template = (ASSETS / "shell.html").read_text()
        for name, value in substitutions.items():
            template = template.replace(f"@@{name}@@", value)
        if re.search(r"@@[A-Z_]+@@", template):
            raise RuntimeError("Unresolved HTML placeholder")
        return template

    def render_diagrams(self, command):
        config = ASSETS / "mermaid-config.json"
        puppeteer = ASSETS / "puppeteer-config.json"
        (ASSETS / "diagrams").mkdir(exist_ok=True)
        help_text = subprocess.run([command, "--help"], capture_output=True, text=True, check=True).stdout
        size_args = ["--size", "1400"] if "--size" in help_text else ["-w", "1400"]
        with tempfile.TemporaryDirectory() as temp:
            for key, source in self.diagrams.items():
                output = ASSETS / "diagrams" / f"{key}.png"
                if output.exists():
                    continue
                input_path = Path(temp) / f"{key}.mmd"
                input_path.write_text(source)
                subprocess.run([command, "-i", str(input_path), "-o", str(output), "-c", str(config),
                                "-p", str(puppeteer), "-b", "transparent", *size_args, "-s", "2"], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--render-diagrams", action="store_true", help="Render missing diagram PNGs with Mermaid CLI")
    parser.add_argument("--mmdc", default="mmdc", help="Path to Mermaid CLI")
    parser.add_argument("--check", action="store_true", help="Check whether index.html matches the current Markdown")
    args = parser.parse_args()
    builder = GuideBuilder()
    output = builder.build()
    if args.render_diagrams:
        builder.render_diagrams(args.mmdc)
    missing = [key for key in builder.diagrams if not (ASSETS / "diagrams" / f"{key}.png").exists()]
    if missing:
        raise SystemExit("Missing diagrams. Run with --render-diagrams and an installed Mermaid CLI.")
    destination = ROOT / "index.html"
    if args.check:
        if not destination.exists() or destination.read_text() != output:
            raise SystemExit("index.html is out of date; run python build_guide.py")
        print("HTML matches the Markdown source.")
    else:
        destination.write_text(output, encoding="utf-8")
        manifest = {
            "documents": {value["source"]: hashlib.sha256((ROOT / value["source"]).read_bytes()).hexdigest() for value in PAGES.values()},
            "code_blocks": [{key: value for key, value in item.items() if key != "text"} for item in builder.code_manifest],
            "diagram_count": len(builder.diagrams),
            "runtime_network_required": False,
        }
        (ASSETS / "content-manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
        print(f"Built {destination.name}: {len(PAGES)} documents, {len(builder.code_manifest)} code blocks, {len(builder.diagrams)} diagrams.")


if __name__ == "__main__":
    main()
