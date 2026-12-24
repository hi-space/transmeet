"""개요 그림의 번호 항목 → 주제 카드 링크."""
import html
import re

from runtime import visual
from runtime.figure_links import link_points

HEAD = '<svg class="ov-wide" viewBox="0 0 1120 800" role="img"><title>t</title><rect width="1120" height="800" fill="var(--paper)"/>'


def hits(body, titles):
    out = link_points(HEAD + body + "</svg>", {n: (f"topic-{n}", t) for n, t in titles.items()}, html.escape)
    return out, [(int(m[0]), *map(int, m[1:])) for m in
                 re.findall(r'href="#topic-(\d+)"[^>]*><rect x="(-?\d+)" y="(-?\d+)" width="(\d+)" height="(\d+)"', out)]


def badge(n, x, y):
    return f'<circle cx="{x}" cy="{y}" r="13"/><text x="{x}" y="{y + 5}" font-size="15" text-anchor="middle">{n}</text>'


def test_box_with_a_badge_becomes_one_link_and_drawing_is_untouched():
    body = '<rect x="40" y="60" width="300" height="90"/>' + badge(1, 62, 84) + '<text x="84" y="90">워크숍</text>'
    out, found = hits(body, {1: 'A "B"'})
    (n, x, y, w, h), = found
    assert n == 1 and x <= 40 and y <= 60 and x + w >= 340 and y + h >= 150 and w < 330
    assert body in out and 'role="group"' in out and 'aria-label="A &quot;B&quot; 설명으로 이동"' in out


def test_table_row_is_clickable_to_its_last_cell_but_a_plain_label_is_not_extended():
    row = badge(2, 30, 156) + "".join(f'<text x="{x}" y="161">칸</text>' for x in (56, 354, 622, 890))
    _, ((_, _, _, w, _),) = hits(row, {2: "행"})
    assert w > 860
    pair = badge(2, 30, 156) + '<text x="56" y="161">이름</text><text x="700" y="161">다른 것</text>'
    _, ((_, _, _, w, _),) = hits(pair, {2: "이름"})
    assert w < 120


def test_only_numbers_with_a_card_and_a_badge_are_linked():
    body = badge(7, 100, 100) + '<text x="300" y="300">2</text>' + '<text x="400" y="400">③ 단편 용어</text>'
    _, found = hits(body, {2: "둘", 3: "셋"})
    assert [f[0] for f in found] == [3]  # 7 은 카드가 없고, 2 는 배지가 아닌 숫자


def test_smaller_item_is_stacked_above_a_larger_one_and_translate_is_applied():
    body = ('<rect x="0" y="0" width="300" height="200"/>' + badge(1, 10, 10)
            + '<g transform="translate(100 100)"><rect x="0" y="0" width="80" height="40"/>' + badge(2, 5, 5) + "</g>")
    _, found = hits(body, {1: "큰", 2: "작은"})
    assert [f[0] for f in found] == [1, 2] and 80 <= found[1][1] <= 100


def test_unparseable_svg_is_returned_as_is():
    broken = '<svg viewBox="0 0 1 1"><g></svg>'
    assert link_points(broken, {1: ("topic-1", "x")}, html.escape) == broken


def test_badge_on_the_border_of_stacked_boxes_belongs_to_the_box_it_opens():
    body = '<rect x="20" y="60" width="280" height="80"/><rect x="20" y="144" width="280" height="110"/>' + badge(2, 20, 144)
    _, ((_, _, y, _, h),) = hits(body, {2: "아래 상자"})
    assert y > 120 and y + h >= 254


def test_badge_left_of_a_box_links_the_whole_box():
    body = badge(5, 20, 100) + '<rect x="50" y="60" width="290" height="80"/><text x="62" y="105">가운데 줄</text>'
    _, ((_, x, y, w, h),) = hits(body, {5: "상자"})
    assert x <= 14 and x + w >= 340 and y <= 60 and y + h >= 140


def test_points_go_to_the_topic_that_covers_them_and_fall_back_to_the_note_below():
    w = {"points": [{"n": 1, "title": "저장소"}, {"n": 2, "title": "배포"}, {"n": 3, "title": "관제"}],
         "topics": [{"id": "a", "title": "<b>수집</b>"}, {"id": "b", "title": "단계 배포"}]}
    visual.attach_topics(w["points"], [{"n": 2, "topic": "b"}, {"n": "1", "topic": "a"}, {"n": 3, "topic": "없는 주제"}])
    assert visual.point_targets(w) == {1: ("topic-1", "수집"), 2: ("topic-2", "단계 배포"), 3: ("point-3", "관제")}
    visual.attach_topics(w["points"], None)  # 기획에 번호가 없던 예전 산출물
    assert visual.point_targets(w)[1] == ("point-1", "저장소")
