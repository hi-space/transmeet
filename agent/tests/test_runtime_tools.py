import pytest

from runtime import tools
from runtime.workspace import ToolPathError, create_workspace


@pytest.fixture
def ws(tmp_path):
    return create_workspace("s" * 33, base=tmp_path)


def names(ts):
    return {t.name for t in ts}


def by_name(ws, *wanted):
    return {t.name: t for t in tools.make_tools(ws, wanted)}


def test_make_tools_filters_by_name(ws):
    assert names(tools.make_tools(ws, ["write_file", "read_file"])) == {"write_file", "read_file"}
    for name in ("nope", "bash", "edit_file"):  # 셸은 더 주지 않는다
        with pytest.raises(KeyError):
            tools.make_tools(ws, [name])


def test_write_read_roundtrip(ws):
    t = by_name(ws, "write_file", "read_file")
    assert "wrote" in t["write_file"].invoke({"path": "a.txt", "content": "hello world"})
    assert t["read_file"].invoke({"path": "a.txt"}) == "hello world"


def test_write_creates_subdirectories(ws):
    t = by_name(ws, "write_file")
    t["write_file"].invoke({"path": "diagrams/x/y.svg", "content": "<svg/>"})
    assert (ws.root / "diagrams" / "x" / "y.svg").exists()


@pytest.mark.parametrize("bad", ["../x", "/etc/passwd", "skills/../../x", ""])
def test_paths_outside_workspace_rejected(ws, bad):
    t = by_name(ws, "read_file", "write_file")
    assert "error" in t["read_file"].invoke({"path": bad}).lower()
    assert "error" in t["write_file"].invoke({"path": bad, "content": "x"}).lower()
    with pytest.raises(ToolPathError):
        ws.resolve(bad)


def test_read_missing_file_is_error_string(ws):
    t = by_name(ws, "read_file")
    assert "not found" in t["read_file"].invoke({"path": "nope.txt"})


def test_load_skill_lists_bundle(ws):
    t = by_name(ws, "load_skill")
    out = t["load_skill"].invoke({"name": "meeting-research"})
    assert "skills/meeting-research/references/output-format.md" in out
    assert "error" in t["load_skill"].invoke({"name": "nope"}).lower()


def test_workspace_has_skills_link(ws):
    assert (ws.root / "skills" / "meeting-research" / "SKILL.md").exists()
    # 스킬 파일은 링크를 통해 읽을 수 있어야 한다 (resolve 가 skills_dir 하위를 허용)
    assert ws.read_text("skills/meeting-research/SKILL.md").startswith("---")


def test_create_workspace_sanitizes_session_id(tmp_path):
    ws = create_workspace("a/b:c d", base=tmp_path)
    assert ws.root.parent == tmp_path and "/" not in ws.root.name and ":" not in ws.root.name
