"""Page CSS guards: the validator rejects backslashes and url(), and the model cannot fix our CSS."""
from pathlib import Path

ASSETS = Path(__file__).resolve().parents[1] / "skills/meeting-minutes-page/assets"


def test_page_css_has_no_forbidden_constructs():
    for name in ("visual.css", "brief.css"):
        css = (ASSETS / name).read_text(encoding="utf-8")
        assert "\\" not in css and "url(" not in css, name


def test_visual_css_hides_tall_overview_on_desktop():
    css = (ASSETS / "visual.css").read_text(encoding="utf-8")
    assert ".ov-tall{display:none}" in css and "word-break:keep-all" in css
