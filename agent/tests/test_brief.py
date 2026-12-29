import copy
import json
from pathlib import Path

import pytest

from fakes import FakeChatModel, ai
from runtime import brief as B
from runtime.stage import message_text
from runtime.validator import validate_html
from runtime.visual import VisualInputs

ASSETS = Path(__file__).resolve().parents[1] / "skills/meeting-minutes-page/assets"
CSS = (ASSETS / "visual.css").read_text() + (ASSETS / "brief.css").read_text()
INP = VisualInputs(meta={"TITLE": "배포 <점검>", "DATE": "2026-10-06", "START": "10:00", "END": "10:30", "DURATION": "30분",
                         "MEETING_ID": "m1", "GENERATED_AT": "t", "MODEL_ID": "x"}, analysis={}, transcript="", terms_block="")
SVG = '<svg class="ov-wide" viewBox="0 0 560 200" role="img"><title>흐름</title><rect x="1" y="1" width="50" height="20"/></svg>'
FINAL = {
    "points": [{"n": 1, "title": "파이프라인", "bullets": ["금요일 완료"]}],
    "topics": [{"id": "t1", "title": "금요일 완료", "paras": []}],
    "wrapup": [{"lead": "방향", "text": "금요일 완료", "sub": []}],
    "implications": [{"title": "마감", "bullets": ["촉박(추정)"]}],
    "references": [{"title": "CodeDeploy", "url": "https://docs.aws.amazon.com/codedeploy/", "verdict": "na", "note": "확인하지 못했습니다."}],
}
BRIEF = {
    "headline": "<mark>금요일까지 끝냅니다.</mark>", "takeaways": ["알림은 다음 주"],
    "background": [{"lead": "지금 상황", "lines": ["진행 중"]}, {"lead": "걸린 문제", "lines": ["마감 임박", "<script>x</script>"]}],
    "points": [{"n": 1, "title": "파이프라인", "lines": ["금요일 완료"]}],
    "topics": [{"id": "t1", "title": "금요일 완료", "lines": ["알림은 분리"]}],
    "wrapup": [{"lead": "방향", "lines": ["금요일 완료"]}], "implications": [{"lead": "마감", "lines": ["촉박(추정)"]}],
    "references": [{"title": "CodeDeploy", "url": "https://docs.aws.amazon.com/codedeploy/", "verdict": "na", "lines": ["미확인"]}],
}


def changed(**over):
    return {**copy.deepcopy(BRIEF), **over}


def test_brief_errors_accepts_a_faithful_brief():
    assert B.brief_errors(FINAL, BRIEF) == []
    # 주소 없는 출처는 어느 판에도 나가지 않으므로 빠져도 된다
    no_url = {"title": "x", "url": "", "verdict": "na", "note": "출처 없음"}
    assert B.brief_errors({**FINAL, "references": FINAL["references"] + [no_url]}, BRIEF) == []


@pytest.mark.parametrize("bad, word", [
    (changed(headline=" "), "headline"),
    (changed(topics=[]), "topics"),
    (changed(points=[{"n": 2, "title": "x", "lines": ["y"]}]), "points"),
    (changed(references=[]), "references"),
    (changed(references=[{**BRIEF["references"][0], "verdict": "ok"}]), "references"),
    (changed(references=[{**BRIEF["references"][0], "url": "https://evil.example/"}]), "references"),
    (changed(wrapup=[]), "wrapup"),
    (changed(implications="문자열"), "implications"),
    (changed(background="한 단락"), "background"),
    (changed(takeaways="한 줄"), "takeaways"),
    (changed(figures="t1"), "figures"),
    (changed(wrapup=[{"lead": "방향", "text": "예전 형식"}]), "wrapup 1번째"),
    (changed(topics=[{"id": "t1", "title": "x", "lines": "문자열"}]), "topics 1번째"),
    (changed(points=[{"n": 1, "title": "x", "lines": [" "]}]), "points 1번째"),
])
def test_brief_errors_reports_dropped_or_altered_items(bad, word):
    assert any(word in e for e in B.brief_errors(FINAL, bad))


async def test_write_brief_asks_again_with_the_errors():
    llm = FakeChatModel(responses=[ai(json.dumps(changed(topics=[]))), ai("```json\n" + json.dumps(BRIEF, ensure_ascii=False) + "\n```")])
    assert await B.write_brief(llm, INP, FINAL, {}, {}) == BRIEF
    assert "topics" in message_text(llm.calls[1][-1])
    system, user = llm.calls[0]
    assert "확정 정도" in message_text(system) and "금요일 완료" in message_text(user)


async def test_write_brief_recovers_from_broken_json_and_gives_up_after_two_tries():
    llm = FakeChatModel(responses=[ai("{broken"), ai(json.dumps(BRIEF))])
    assert await B.write_brief(llm, INP, FINAL, {}, {}) == BRIEF
    with pytest.raises(ValueError, match="topics"):
        await B.write_brief(FakeChatModel(responses=[ai(json.dumps(changed(topics=[])))] * 2), INP, FINAL, {}, {})


def test_one_line_is_text_and_several_lines_are_bullets():
    two = changed(points=[{"n": 1, "title": "파이프라인", "lines": ["금요일 완료", "알림은 분리"]}])
    html = B.render_brief(INP, two, {}, "")
    assert "<li>금요일 완료</li><li>알림은 분리</li>" in html
    assert "<div>촉박(추정)</div>" in html


def test_render_order_folded_references_and_validity():
    html = B.render_brief(INP, BRIEF, {"overview-wide": SVG, "t1": SVG.replace(' class="ov-wide"', "")}, CSS)
    assert validate_html(html) == []
    heads = ["금요일까지 끝냅니다.", "<h2>백그라운드", "<h2>전체 구조", "<h2>회의 정리", "<h2>시사점", "<h2>공식 자료 대조", "<h2>주제별 핵심"]
    order = [html.index(h) for h in heads]
    assert order == sorted(order)
    assert '<details class="fold">' in html and "1건, 확인 필요 1건" in html
    assert html.count("<svg") == 2 and 'id="point-1"' in html
    assert "<script" not in html and "배포 &lt;점검&gt;" in html
    assert B.FULL_URL in html and 'aria-current="page">간결히' in html


def test_render_leaves_out_empty_sections():
    empty = changed(points=[], wrapup=[], implications=[], references=[], background=[])
    html = B.render_brief(INP, empty, {}, CSS)
    assert validate_html(html) == []
    for name in ("백그라운드", "전체 구조", "회의 정리", "시사점", "공식 자료 대조"):
        assert name not in html.split("</style>")[1]
    assert "주제별 핵심" in html


async def test_brief_figure_number_opens_the_topic_card():
    badge = '<circle cx="20" cy="20" r="12"/><text x="20" y="25" font-size="15" text-anchor="middle">1</text></svg>'
    final = {**FINAL, "points": [{**FINAL["points"][0], "topic": "t1"}]}
    short = await B.write_brief(FakeChatModel(responses=[ai(json.dumps(BRIEF))]), INP, final, {}, {})
    html = B.render_brief(INP, short, {"overview-wide": SVG.replace("</svg>", badge)}, "")
    assert 'href="#topic-1"' in html and '<article class="card" id="topic-1">' in html and 'href="#point-' not in html


FIGURES = {"overview-wide": SVG, "t1": SVG.replace("흐름", "배포 순서").replace(' class="ov-wide"', "")}


@pytest.mark.parametrize("figures, count", [(["t1"], 2), ([], 1), (["없는 그림"], 1), (None, 2)])
def test_overview_is_always_shown_and_topic_figures_only_when_chosen(figures, count):
    html = B.render_brief(INP, changed(figures=figures), FIGURES, CSS)
    assert validate_html(html) == []
    assert html.count("<svg") == count
    assert "<h2>전체 구조" in html and 'id="point-1"' in html and "알림은 분리" in html


async def test_write_brief_shows_the_model_what_each_figure_says():
    llm = FakeChatModel(responses=[ai(json.dumps(changed(figures=[])))])
    final = {**FINAL, "overview_caption": "왼쪽부터 읽습니다"}
    short = await B.write_brief(llm, INP, final, {}, {**FIGURES, "overview-tall": ""})
    user = message_text(llm.calls[0][-1])
    assert short["figures"] == []
    assert "- `overview`: (늘 들어감) 왼쪽부터 읽습니다" in user and "- `t1`" in user and "배포 순서" in user
    assert B.figure_list(final, {"t1": ""}) == "(없음)"


def test_invitees_show_on_both_technical_pages():
    from dataclasses import replace
    inp = replace(INP, schedule={"title": "", "invitees": ["김민수", "<b>이서연", "jw.yang (doosan.com)"], "purpose": ""})
    short, full = B.render_brief(inp, BRIEF, {}, ""), B.v.render_page(inp, FINAL, {}, "")
    assert "참석 예정자: 김민수 · &lt;b&gt;이서연 · jw.yang<" in short and "doosan.com" not in short + full
    assert "<dt>참석 예정자</dt><dd>김민수 · &lt;b&gt;이서연 · jw.yang</dd>" in full
    assert "참석 예정자" not in B.render_brief(INP, BRIEF, {}, "") + B.v.render_page(INP, FINAL, {}, "")
