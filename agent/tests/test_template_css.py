"""Page CSS guards: the validator rejects backslashes and url(), and the model cannot fix our CSS."""
from pathlib import Path

ASSETS = Path(__file__).resolve().parents[1] / "skills/meeting-minutes-page/assets"


def test_page_css_has_no_forbidden_constructs():
    for name in ("visual.css", "brief.css", "business.css"):
        css = (ASSETS / name).read_text(encoding="utf-8")
        assert "\\" not in css and "url(" not in css, name


def test_visual_css_hides_tall_overview_on_desktop():
    css = (ASSETS / "visual.css").read_text(encoding="utf-8")
    assert ".ov-tall{display:none}" in css and "word-break:keep-all" in css


def test_brief_point_grid_does_not_reach_nested_bullets():
    """번호 설명 안의 불릿까지 두 칸 격자가 걸리면 글자가 한 자씩 세로로 깨진다."""
    css = (ASSETS / "brief.css").read_text(encoding="utf-8")
    assert ".pts>li{" in css and ".pts li{" not in css


def test_brief_topics_read_top_to_bottom():
    """주제를 신문처럼 두 단으로 흘리면 첫 주제 옆에 중간 주제가 놓여 읽는 순서를 알 수 없다."""
    css = (ASSETS / "brief.css").read_text(encoding="utf-8")
    assert ".cards{columns" not in css and ".card{display:grid" in css
