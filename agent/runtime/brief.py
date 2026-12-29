"""시각 회의록의 간결판: 검토가 끝난 본문(`visual/final.json`)을 모델 호출 한 번으로 줄이고 같은 그림으로 렌더한다.

원문·리서치를 다시 읽지 않으므로 사실과 그림이 시각판과 같다. 모델이 항목을 빠뜨리거나 출처를 바꾸면
한 번 되묻고, 그래도 틀리면 예외를 던진다 — 부르는 쪽(graph)은 시각판만 발행한다.
개요 그림은 늘 넣고, 주제 그림은 모델이 `figures` 로 고른 것만 넣는다.
"""
from __future__ import annotations

import html as html_lib
import logging
import re
from typing import Any, Dict, List

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage

from . import visual as v
from .model import astream_with_retry
from .publish import BRIEF_URL, FULL_URL
from .stage import message_text

logger = logging.getLogger(__name__)

LIST_FIELDS = ("takeaways", "background", "points", "wrapup", "implications", "references", "topics", "figures")
FIGURE_TEXT_MAX = 700


def switch_nav(current: str) -> str:
    """간결판 ↔ 시각판 전환 링크. 실제 주소는 발행할 때 정해진다(publish.publish_html)."""
    items = "".join(f'<span aria-current="page">{label}</span>' if key == current else f'<a href="{url}">{label}</a>'
                    for key, url, label in (("brief", BRIEF_URL, "간결히"), ("full", FULL_URL, "자세히")))
    return f'<nav class="switch" aria-label="보기 전환">{items}</nav>\n'


def _refs(data: Dict[str, Any]) -> List[tuple]:
    """페이지에 실제로 나가는 출처만(시각판도 `https://` 가 아닌 항목은 그리지 않는다)."""
    return [(r.get("url"), r.get("verdict")) for r in v._dicts(data.get("references")) if str(r.get("url", "")).startswith("https://")]


def brief_errors(final: Dict[str, Any], brief: Dict[str, Any]) -> List[str]:
    """간결판이 원본의 항목을 빠뜨리거나 바꾼 곳. 글의 내용은 보지 않는다."""
    errors = [f"{k} 는 배열이어야 합니다" for k in LIST_FIELDS if not isinstance(brief.get(k, []), list)]
    if not str(brief.get("headline") or "").strip():
        errors.append("headline 이 비었습니다")
    for key, field in (("topics", "id"), ("points", "n")):
        want = [str(x.get(field)) for x in v._dicts(final.get(key))]
        got = [str(x.get(field)) for x in v._dicts(brief.get(key))]
        if want != got:
            errors.append(f"{key} 의 {field} 가 원본과 다릅니다: 원본 {want}, 간결판 {got}")
    for key in ("wrapup", "implications"):
        want, got = len(v._dicts(final.get(key))), len(v._dicts(brief.get(key)))
        if want != got:
            errors.append(f"{key} 항목 수가 원본과 다릅니다: 원본 {want}, 간결판 {got}")
    for key in ("background", "points", "wrapup", "implications", "references", "topics"):
        for i, x in enumerate(v._dicts(brief.get(key)), 1):
            lines = x.get("lines")
            if not (isinstance(lines, list) and lines and all(isinstance(s, str) and s.strip() for s in lines)):
                errors.append(f"{key} {i}번째 항목의 lines 는 비어 있지 않은 문자열 배열이어야 합니다")
    if _refs(final) != _refs(brief):
        errors.append("references 의 url·verdict·순서가 원본과 다릅니다")
    return errors


def _figure_text(svg: str) -> str:
    """그림 속 글자. 모델은 그림을 볼 수 없으므로 본문과 겹치는지 이것으로 판단한다."""
    words = re.findall(r"<(?:title|desc|text)\b[^>]*>(.*?)</(?:title|desc|text)>", svg, re.S)
    text = " / ".join(filter(None, (" ".join(re.sub(r"<[^>]+>", " ", w).split()) for w in words)))
    return html_lib.unescape(text)[:FIGURE_TEXT_MAX]


def figure_list(final: Dict[str, Any], svgs: Dict[str, str]) -> str:
    """고를 수 있는 주제 그림. 개요 그림은 늘 들어가므로 겹치는지 견줄 수 있게 함께 보여준다."""
    items = [("overview", svgs.get("overview-wide") or svgs.get("overview-tall"), f"(늘 들어감) {final.get('overview_caption') or ''}")]
    items += [(str(x.get("id")), svgs.get(str(x.get("id"))), x.get("caption")) for x in v._dicts(final.get("topics"))]
    return "\n".join(f"- `{key}`: {caption or ''}\n  그림 속 글자: {_figure_text(svg)}" for key, svg, caption in items if svg) or "(없음)"


def _shows(w: Dict[str, Any], key: str) -> bool:
    """`figures` 가 없으면 고르지 않은 것이므로 모두 보여준다."""
    return w.get("figures") is None or key in w["figures"]


async def write_brief(llm, inp: v.VisualInputs, final: Dict[str, Any], usage: Dict[str, int],
                      svgs: Dict[str, str]) -> Dict[str, Any]:
    msgs: List[Any] = [SystemMessage(content=v.system("page_tone", "page_brief")),
                       HumanMessage(content=f"{v._head(inp)}\n\n### 시각 회의록 본문 (final.json)\n```json\n{v._dump(final)}\n```\n\n### 그림 목록\n{figure_list(final, svgs)}")]
    for attempt in range(2):
        ai = await astream_with_retry(llm, msgs)
        v._add_usage(usage, ai)
        text = message_text(ai)
        try:
            data = v.parse_json(text)
            errors = brief_errors(final, data)
        except ValueError as e:
            errors = [f"JSON 파싱 오류: {e}"]
        if not errors:
            v.attach_topics(data.get("points"), final.get("points"))
            logger.info("[brief] figures kept: %s of %s", data.get("figures"), [k for k, svg in svgs.items() if svg])
            return data
        logger.warning("[brief] rejected (attempt %d): %s", attempt + 1, errors[:3])
        msgs = msgs + [AIMessage(content=text or "(빈 응답)"), HumanMessage(
            content="아래 문제를 고쳐 JSON 전체를 다시 출력하세요.\n" + "\n".join(f"- {e}" for e in errors))]
    raise ValueError("간결판을 만들지 못했습니다: " + "; ".join(errors[:3]))


def _lines(item: Dict[str, Any]) -> str:
    """한 줄이면 글로, 여러 줄이면 불릿으로."""
    lines = item.get("lines")
    return v.ul(lines) if len(lines) > 1 else v.t(lines[0])


def _rows(items: Any) -> str:
    return "".join(f"<li><b>{v.t(x.get('lead'))}</b><div>{_lines(x)}</div></li>" for x in v._dicts(items))


def _block(title: str, items: Any, cls: str = "rows") -> str:
    rows = _rows(items)
    return f'<section class="block"><h2>{title}</h2><ul class="{cls}">{rows}</ul></section>\n' if rows else ""


def _references(items: Any) -> str:
    refs = [r for r in v._dicts(items) if str(r.get("url", "")).startswith("https://")]
    if not refs:
        return ""
    rows = ""
    for r in refs:
        cls, label = v.VERDICT.get(r.get("verdict"), v.VERDICT["na"])
        rows += (f'<li><div><a href="{html_lib.escape(r["url"])}">{html_lib.escape(str(r.get("title", "")))}</a>'
                 f'<span class="badge {cls}">{label}</span></div><div>{_lines(r)}</div></li>')
    check = sum(r.get("verdict") != "ok" for r in refs)
    count = f"{len(refs)}건" + (f", 확인 필요 {check}건" if check else "")
    return ('<section class="block" data-section="references"><details class="fold">'
            f'<summary><h2>공식 자료 대조 <span class="count">{count}</span></h2></summary>'
            f'<ul class="rows">{rows}</ul></details></section>\n')


def render_brief(inp: v.VisualInputs, w: Dict[str, Any], svgs: Dict[str, str], css: str) -> str:
    m, e = inp.meta, html_lib.escape
    people = v.invitees(inp)
    people_line = f"<br>참석 예정자: {people}" if people else ""
    ov_svg = v.overview_svg(w, svgs)
    points = "".join(f'<li id="point-{e(str(p.get("n", "")))}"><span class="num">{v.circled(p.get("n"))}</span>'
                     f'<div><b>{v.t(p.get("title"))}</b><div class="ln">{_lines(p)}</div></div></li>'
                     for p in v._dicts(w.get("points")))
    overview = ('<section data-section="summary"><h2>전체 구조</h2>'
                + (f'<figure class="overview">{ov_svg}{v.LEGEND}</figure>' if ov_svg else "")
                + (f'<ol class="pts">{points}</ol>' if points else "") + "</section>\n") if ov_svg or points else ""
    cards = ""
    for i, topic in enumerate(v._dicts(w.get("topics")), start=1):
        key = str(topic.get("id", ""))
        svg = svgs.get(key, "") if _shows(w, key) else ""
        cards += (f'<article class="card" id="topic-{i}"><h3>{v.t(topic.get("title"))}</h3>{v.ul(topic.get("lines"))}'
                  + (f"<figure>{svg}</figure>" if svg else "") + "</article>")
    return f"""<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{e(m['TITLE'])} · 미팅록</title>
<meta name="transmeet:meeting-id" content="{e(m['MEETING_ID'])}">
<meta name="transmeet:generated-at" content="{e(m['GENERATED_AT'])}">
<meta name="transmeet:model" content="{e(m['MODEL_ID'])}">
<meta name="transmeet:style" content="visual-brief">
<style>
{css}
</style>
</head>
<body>
<main class="brief">
{switch_nav("brief")}<header data-section="header"><h1>{e(m['TITLE'])}</h1><p class="meta">{e(m['DATE'])} {e(m['START'])}–{e(m['END'])} ({e(m['DURATION'])}){people_line}</p></header>
<section class="block key" data-section="tldr"><p class="lead">{v.t(w.get('headline'))}</p>{v.ul(w.get('takeaways'), 'take')}</section>
{_block("백그라운드", w.get("background"), "rows bg")}{overview}{_block("회의 정리", w.get("wrapup"))}{_block("시사점", w.get("implications"))}{_references(w.get("references"))}<section data-section="discussion"><h2>주제별 핵심</h2><div class="cards">{cards or v.EMPTY}</div></section>
</main>
</body>
</html>
"""
