"""The meeting-page LangGraph.

prepare → analyze → sources → assemble → validate → (brief → publish | assemble | fail)

- sources: research, then (insights ∥ page plan) inside one node, so nothing waits on an
  unrelated branch. The plan is a separate call on purpose — folding it into analyze cut the
  collected facts by 22% and dropped the research findings from the body.
- assemble: writes the text while drawing every figure, reviews it, and code renders a fixed
  layout (`runtime/visual.py`).
- business: meetings with `style=business` take their own path after prepare —
  business_study → business_research → business_compose → validate → publish (`runtime/business.py`).
- brief: shortens the reviewed text with one more call and renders it with the same figures
  (`runtime/brief.py`). It never blocks publishing: on failure or timeout only the full page
  goes out.

Every model-using node sends the transcript once and runs a short tool loop
(`stage.run_stage`). Deterministic work (header values, layout, validation, publishing) is
done in code, not by the model.
"""
from __future__ import annotations

import asyncio
import html as html_lib
import json
import logging
import operator
import re
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Any, Awaitable, Callable, Dict, List, Optional, TypedDict

from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.graph import END, START, StateGraph
from pydantic import BaseModel, ConfigDict, Field

from . import brief as brief_page
from . import business, business_page
from . import events, visual
from .meta import derive_meta, meeting_schedule, render_transcript, schedule_block
from .model import ALLOWED_MODEL_IDS, astream_with_retry
from .publish import PublishedPage, PublishError
from .stage import run_stage
from .tools import make_tools
from .validator import validate_html
from .web_search import WebSearchClient, make_web_search_tool
from .workspace import DEFAULT_SKILLS_DIR, DEFAULT_WORK_BASE, Workspace, create_workspace

logger = logging.getLogger(__name__)

PROMPTS_DIR = Path(__file__).resolve().parent / "prompts"
ASSETS_REL = "skills/meeting-minutes-page/assets"
STAGE_ITERATIONS = {"research": 20, "insights": 6}
STYLES = ("visual", business.STYLE)  # 기술 미팅, 비즈니스 미팅
DEFAULT_STYLE = "visual"
RETIRED_STYLES = ("detailed",)
BRIEF_TIMEOUT_S = 240.0  # 간결판 호출이 멈춰도 시각판 발행을 붙잡지 않는다
HHMM_RE = re.compile(r"^(\d{1,2}):(\d{2})")
NO_RESEARCH_TEXT = '<p class="time">리서치 대상이 되는 외부 사실이 없었습니다.</p>'
NO_INSIGHTS_TEXT = '<p class="time">추가 인사이트 없음 — 결정과 액션 아이템이 논의를 충분히 반영합니다.</p>'


# ─── Structured analysis (analyze 단계의 도구 스키마) ──────────────────────────

class Topic(BaseModel):
    start: str = Field(description="HH:MM")
    end: str = Field(description="HH:MM")
    title: str = Field(description="12자 이내 명사형 제목")
    summary: str = Field(description="2~3문장 요지")


class ResearchTarget(BaseModel):
    claim: str
    said_at: str = Field(description="HH:MM")
    query: str = Field(description="영어 검색어, 200자 이내")


class Term(BaseModel):
    term: str = Field(description="정식 표기 (예: MACC, Databricks, EDP)")
    variants: List[str] = Field(default_factory=list, description="녹취에 나온 다른/잘못된 표기 (예: MSCC, 데이터베이스)")
    meaning: str = Field(description="이 미팅 맥락에서의 뜻, 한 줄 한국어")
    count: int = Field(default=1, description="언급 횟수(변형 표기 포함, 대략)")


class SummaryGroup(BaseModel):
    heading: str = Field(description="소제목: 배경·목적 / 주요 논의 / 합의·결정 / 남은 일 중 하나")
    points: List[str] = Field(default_factory=list, description="불릿 각 1~2문장. 핵심 구절은 <b>, 숫자·일정은 <mark> 로 감싼다")


class Analysis(BaseModel):
    # 검증 오류 문자열은 로그와 재시도 프롬프트로 간다. 입력값(회의 내용)은 빼고 위치와 사유만 남긴다.
    model_config = ConfigDict(hide_input_in_errors=True)

    summary: List[SummaryGroup] = Field(default_factory=list, description="회의 전체 요약: 소제목 그룹 3~4개, 그룹마다 불릿")
    terms: List[Term] = Field(default_factory=list)
    topics: List[Topic] = Field(default_factory=list)
    research_targets: List[ResearchTarget] = Field(default_factory=list)


# ─── State ───────────────────────────────────────────────────────────────────

def merge_usage(a: Optional[Dict[str, int]], b: Optional[Dict[str, int]]) -> Dict[str, int]:
    out = dict(a or {})
    for k, v in (b or {}).items():
        out[k] = out.get(k, 0) + int(v)
    return out


class PageState(TypedDict, total=False):
    meeting: Dict[str, Any]
    messages: List[Dict[str, Any]]
    model_id: str
    style: str
    work_dir: str
    meta: Dict[str, str]
    analysis: Dict[str, Any]
    research_html: str
    insights_html: str
    visual_plan: Optional[Dict[str, Any]]
    references: List[Dict[str, Any]]
    page_path: str
    validation_errors: List[str]
    assemble_attempts: int
    brief_ready: bool
    published: Optional[Dict[str, Any]]
    failed: bool
    usage: Annotated[Dict[str, int], merge_usage]
    stage_errors: Annotated[List[str], operator.add]


Publisher = Callable[..., Awaitable[PublishedPage]]  # (meeting_id, html, title, summary, full_html=None)
LlmFactory = Callable[[str, str], Any]  # (model_id, stage) -> chat model


@dataclass
class GraphDeps:
    llm_factory: LlmFactory
    publisher: Publisher
    web_search: Optional[WebSearchClient] = None
    skills_dir: Path = DEFAULT_SKILLS_DIR
    work_base: Path = DEFAULT_WORK_BASE
    max_iterations: Dict[str, int] = field(default_factory=lambda: dict(STAGE_ITERATIONS))
    max_assemble_attempts: int = 3
    brief_timeout_s: float = BRIEF_TIMEOUT_S
    max_bytes: int = 1_500_000
    tz_name: str = "Asia/Seoul"


class PayloadError(ValueError):
    """The invocation payload is unusable (not retryable)."""


def initial_state(payload: Dict[str, Any], session_id: str, deps: GraphDeps) -> PageState:
    meeting = payload.get("meeting") if isinstance(payload, dict) else None
    messages = payload.get("messages") if isinstance(payload, dict) else None
    if not isinstance(meeting, dict) or not str(meeting.get("meetingId", "")).strip():
        raise PayloadError("meeting.meetingId is required")
    if not isinstance(messages, list) or not messages:
        raise PayloadError("기록이 없습니다")
    model_id = meeting.get("modelId") or ALLOWED_MODEL_IDS[0]
    if model_id not in ALLOWED_MODEL_IDS:
        raise PayloadError(f"model not allowed: {model_id}")
    style = meeting.get("style") or DEFAULT_STYLE
    if style in RETIRED_STYLES:  # 배포가 엇갈린 동안 예전 백엔드가 보낼 수 있다
        style = DEFAULT_STYLE
    if style not in STYLES:
        raise PayloadError(f"unknown page style: {style}")
    ws = create_workspace(session_id, base=deps.work_base, skills_dir=deps.skills_dir)
    ws.write_json("meeting.json", meeting)
    ws.write_json("transcript.json", messages)
    ws.write_text("transcript.txt", render_transcript(messages, tz_name=deps.tz_name))
    return PageState(
        meeting=meeting, messages=messages, model_id=model_id, style=style, work_dir=str(ws.root),
        assemble_attempts=0, validation_errors=[], published=None, failed=False, usage={}, stage_errors=[],
    )


# ─── Helpers ─────────────────────────────────────────────────────────────────

@lru_cache(maxsize=None)
def _prompt(name: str) -> str:
    return (PROMPTS_DIR / f"{name}.md").read_text(encoding="utf-8")


def system_prompt(stage: str) -> str:
    return _prompt("common") + "\n\n" + _prompt(stage)


def _ws(state: PageState, deps: GraphDeps) -> Workspace:
    return Workspace(root=Path(state["work_dir"]), skills_dir=deps.skills_dir)


def _transcript_block(ws: Workspace, state: PageState, extra: str = "") -> str:
    meta = state.get("meta") or {}
    head = f"미팅: {meta.get('TITLE', '')} · {meta.get('DATE', '')} {meta.get('START', '')}–{meta.get('END', '')} ({meta.get('DURATION', '')})"
    return f"{head}{extra}\n\n### 트랜스크립트 (transcript.txt)\n```\n{ws.read_text('transcript.txt')}\n```"


def _topics_block(analysis: Dict[str, Any]) -> str:
    lines = [f"{i}. [{t.get('start', '')}–{t.get('end', '')}] {t.get('title', '')} — {t.get('summary', '')}"
             for i, t in enumerate(analysis.get("topics") or [], start=1)]
    return "### 주제 분할 (analysis.json → topic-N 번호)\n" + ("\n".join(lines) or "(없음)")


def _terms_block(analysis: Dict[str, Any]) -> str:
    """analyze 단계가 찾은 용어의 정식 표기. 모든 후속 단계가 본문·인용에 이 표기만 쓴다."""
    terms = analysis.get("terms") or []
    if not terms:
        return "### 용어 표기 (analysis.json → terms)\n(없음)"
    lines = []
    for t in terms:
        variants = ", ".join(v for v in (t.get("variants") or []) if v and v != t.get("term"))
        lines.append(f"- **{t.get('term', '')}**" + (f" (녹취 표기: {variants})" if variants else "") + f" — {t.get('meaning', '')}")
    return ("### 용어 표기 (analysis.json → terms)\n본문·인용·캡션에서는 아래 **정식 표기만** 씁니다. 녹취 표기(음성 인식 오류)가 "
            "인용 원문에 있으면 정식 표기로 바로잡습니다.\n" + "\n".join(lines))


def _hhmm(value: str, fallback: str) -> str:
    m = HHMM_RE.match((value or "").strip())
    return f"{int(m.group(1)):02d}:{m.group(2)}" if m else fallback


def _css(ws: Workspace, name: str) -> str:
    return ws.read_text(f"{ASSETS_REL}/{name}").strip()


def _visual_inputs(ws: Workspace, state: PageState) -> visual.VisualInputs:
    analysis = state.get("analysis") or {}
    return visual.VisualInputs(meta=state["meta"], analysis=analysis, transcript=ws.read_text("transcript.txt"),
                               terms_block=_terms_block(analysis), research_html=state.get("research_html") or "",
                               insights_html=state.get("insights_html") or "", skills_dir=ws.skills_dir,
                               schedule=meeting_schedule(state["meeting"]))


def _escape(value: str) -> str:
    return html_lib.escape(value or "", quote=False)


# ─── Graph ───────────────────────────────────────────────────────────────────

def build_graph(deps: GraphDeps):
    def llm(state: PageState, stage: str):
        return deps.llm_factory(state["model_id"], stage)

    async def prepare(state: PageState) -> PageState:
        events.emit(events.status("미팅 기록을 준비합니다"))
        meta = derive_meta(state["meeting"], state["messages"], tz_name=deps.tz_name)
        return {"meta": meta}

    async def analyze(state: PageState) -> PageState:
        ws = _ws(state, deps)
        info = schedule_block(meeting_schedule(state["meeting"]))
        events.emit(events.status("녹취록을 분석합니다 — 용어·주제·전체 요약"))
        # 구조화 출력은 Analysis 도구 호출로 받는다(Opus 5.5 는 Bedrock 에서 tool_choice 강제를 지원하지 않아 auto + 프롬프트 지시).
        # 스트리밍이라 긴 첫 토큰 대기에도 끊기지 않는다.
        bound = llm(state, "analyze").bind_tools([Analysis])
        msgs = [SystemMessage(content=system_prompt("analyze")), HumanMessage(content=_transcript_block(ws, state, f"\n\n{info}" if info else ""))]
        result: Any = None
        for attempt in range(2):
            ai = await astream_with_retry(bound, msgs)
            calls = [c for c in (ai.tool_calls or []) if c.get("name") == "Analysis"] or list(ai.tool_calls or [])
            try:
                if not calls:
                    raise ValueError("model returned no Analysis tool call")
                result = Analysis.model_validate(calls[0].get("args") or {})
                break
            except Exception as e:
                if attempt == 1:
                    raise
                logger.warning("[analyze] unusable structured output, retrying once: %s", e)
                msgs = msgs + [ai, HumanMessage(content=f"출력이 스키마에 맞지 않았습니다 ({e}). Analysis 도구를 스키마대로 다시 호출하세요.")]
        data = result.model_dump() if hasattr(result, "model_dump") else dict(result or {})
        meta = state["meta"]
        if not data.get("topics"):
            data["topics"] = [{"start": meta["START"], "end": meta["END"], "title": meta["TITLE"][:12], "summary": "미팅 전체"}]
        for t in data["topics"]:
            t["start"], t["end"] = _hhmm(t.get("start", ""), meta["START"]), _hhmm(t.get("end", ""), meta["END"])
        ws.write_json("analysis.json", data)
        events.emit(events.status(f"용어 {len(data.get('terms') or [])}개를 정리하고 논의 흐름을 {len(data['topics'])}개 주제로 나눴습니다"))
        usage = getattr(ai, "usage_metadata", None) or {}
        return {"analysis": data, "usage": {k: v for k, v in usage.items() if isinstance(v, int)}}

    async def research(state: PageState) -> PageState:
        ws = _ws(state, deps)
        targets = state["analysis"].get("research_targets") or []
        meta = state["meta"]
        if not targets:
            ws.write_text("research.html", NO_RESEARCH_TEXT)
            events.emit(events.status("리서치 대상이 되는 외부 사실이 없습니다"))
            return {"research_html": NO_RESEARCH_TEXT}
        events.emit(events.status(f"리서치 대상 {len(targets)}개를 검색합니다"))
        tools = make_tools(ws, ["load_skill", "read_file", "write_file"])
        if deps.web_search is not None:
            tools.append(make_web_search_tool(deps.web_search))
        user = (f"{_transcript_block(ws, state)}\n\n{_terms_block(state['analysis'])}\n\n"
                f"### 리서치 대상 (analysis.json → research_targets)\n"
                f"```json\n{json.dumps(targets, ensure_ascii=False, indent=1)}\n```\n\n"
                f"RESEARCH_DATE = {meta['RESEARCH_DATE']}. 산출물: `research.html`.")
        res = await run_stage(name="research", llm=llm(state, "research"), system_prompt=system_prompt("research"),
                              user_prompt=user, tools=tools, max_iterations=deps.max_iterations["research"])
        if ws.exists("research.html") and ws.read_text("research.html").strip():
            html = ws.read_text("research.html")
        else:
            logger.warning("[research] no research.html produced; writing 확인 불가 fallback")
            items = "".join(
                f'<div class="ref card"><div>{_escape(t.get("claim", ""))} <span class="badge na">확인 불가</span></div>'
                f'<div class="why">미팅 [{_escape(t.get("said_at", ""))}] — 공식 출처를 찾지 못했습니다.</div></div>'
                for t in targets)
            html = items + f'<p class="time">조회일 {meta["RESEARCH_DATE"]} · Web Search {deps.web_search.calls if deps.web_search else 0}회</p>'
            ws.write_text("research.html", html)
        return {"research_html": html, "usage": res.usage}

    async def insights(state: PageState) -> PageState:
        ws = _ws(state, deps)
        events.emit(events.status("인사이트를 정리합니다"))
        tools = make_tools(ws, ["load_skill", "read_file", "write_file"])
        user = (f"{_transcript_block(ws, state)}\n\n{_terms_block(state['analysis'])}\n\n{_topics_block(state['analysis'])}\n\n"
                f"### 리서치 결과 (research.html)\n```html\n{state.get('research_html', '')}\n```\n\n산출물: `insights.html`.")
        res = await run_stage(name="insights", llm=llm(state, "insights"), system_prompt=system_prompt("insights"),
                              user_prompt=user, tools=tools, max_iterations=deps.max_iterations["insights"])
        if ws.exists("insights.html") and ws.read_text("insights.html").strip():
            html = ws.read_text("insights.html")
        else:
            logger.warning("[insights] no insights.html produced; using empty text")
            html = NO_INSIGHTS_TEXT
            ws.write_text("insights.html", html)
        return {"insights_html": html, "usage": res.usage}

    async def assemble(state: PageState) -> PageState:
        """첫 시도는 단계별 파이프라인, 검증 실패 뒤 재시도는 모델 없이 그림을 빼고 다시 렌더한다."""
        ws = _ws(state, deps)
        attempts = state.get("assemble_attempts", 0)
        inp = _visual_inputs(ws, state)
        css = _css(ws, "visual.css")
        usage: Dict[str, int] = {}
        if attempts == 0 or not ws.exists("visual/final.json"):
            result = await visual.build_visual_page(lambda stage: llm(state, stage), inp, css, save=ws.write_json,
                                                    plan=state.get("visual_plan"))
            html, written, usage = result.html, result.written, result.usage
        else:
            events.emit(events.status(f"검증 오류로 그림을 빼고 다시 조립합니다 ({attempts}/{deps.max_assemble_attempts - 1})"))
            written = ws.read_json("visual/final.json")
            html = visual.render_page(inp, written, {}, css)
        ws.write_text("page.html", html)
        ws.write_json("page.meta.json", {"title": state["meta"]["TITLE"], "share_summary": visual.share_summary(written)})
        return {"page_path": "page.html", "assemble_attempts": attempts + 1, "usage": usage}

    async def validate(state: PageState) -> PageState:
        ws = _ws(state, deps)
        names = ("page.brief.html", "page.full.html") if state.get("style") == business.STYLE else ("page.html",)
        errors = []
        for name in names:
            errors += validate_html(ws.read_text(name), deps.max_bytes) if ws.exists(name) else [f"{name} was not written"]
        if errors:
            events.emit(events.status("검증 실패, 다시 조립합니다"))
        else:
            events.emit(events.status("검증을 통과했습니다"))
        return {"validation_errors": errors}

    def after_validate(state: PageState) -> str:
        is_business = state.get("style") == business.STYLE
        if not state.get("validation_errors"):
            return "publish" if is_business else "brief"
        if state.get("assemble_attempts", 0) >= deps.max_assemble_attempts:
            return "fail"
        return "business_compose" if is_business else "assemble"

    async def business_study(state: PageState) -> PageState:
        ws = _ws(state, deps)
        usage: Dict[str, int] = {}
        events.emit(events.status("회의를 비즈니스 관점으로 분석합니다 — 요청·조건·결정"))
        study = await business.study_meeting(llm(state, "study"), _visual_inputs(ws, state), usage)
        ws.write_json("analysis.json", study)
        counts = [len(study.get(k) or []) for k in ("topics", "pending", "actions")]
        events.emit(events.status(f"주제 {counts[0]}개, 정할 것 {counts[1]}건, 할 일 {counts[2]}건을 찾았습니다"))
        return {"analysis": study, "usage": usage}

    async def business_research(state: PageState) -> PageState:
        ws = _ws(state, deps)
        usage: Dict[str, int] = {}
        tool = make_web_search_tool(deps.web_search) if deps.web_search is not None else None
        refs = await business.research(llm(state, "research"), _visual_inputs(ws, state), state["analysis"], tool, usage)
        ws.write_json("business/references.json", refs)
        return {"references": refs, "usage": usage}

    async def business_compose(state: PageState) -> PageState:
        """첫 시도는 모델로 쓰고, 검증에 떨어지면 모델 없이 그림을 빼고 다시 렌더한다."""
        ws = _ws(state, deps)
        attempts = state.get("assemble_attempts", 0)
        inp = _visual_inputs(ws, state)
        usage: Dict[str, int] = {}
        if attempts == 0:
            content = await business.compose(lambda stage: llm(state, stage), inp, state["analysis"], state.get("references") or [],
                                             usage, save=ws.write_json)
            ws.write_json("business/final.json", content)
        else:
            events.emit(events.status(f"검증 오류로 그림을 빼고 다시 조립합니다 ({attempts}/{deps.max_assemble_attempts - 1})"))
            content = {**ws.read_json("business/final.json"), "figure": {}, "topic_figures": {}}
        css = "\n".join(_css(ws, name) for name in ("visual.css", "brief.css", "business.css"))
        ws.write_text("page.brief.html", business_page.render(inp, content, css, full=False))
        ws.write_text("page.full.html", business_page.render(inp, content, css, full=True))
        ws.write_json("page.meta.json", {"title": state["meta"]["TITLE"], "share_summary": business_page.share_summary(content)})
        return {"assemble_attempts": attempts + 1, "brief_ready": True, "usage": usage}

    async def brief(state: PageState) -> PageState:
        """시각판이 검증을 통과한 뒤 간결판을 만든다. 실패하면 시각판만 발행한다."""
        ws = _ws(state, deps)
        usage: Dict[str, int] = {}
        events.emit(events.status("한눈에 보는 간결판을 만듭니다"))
        try:
            inp = _visual_inputs(ws, state)
            final = ws.read_json("visual/final.json")
            # 두 번째 조립부터는 그림을 뺐다 — 거절된 그림을 간결판에 다시 넣지 않는다.
            svgs = ws.read_json("visual/svgs.json") if state.get("assemble_attempts", 0) <= 1 else {}
            async with asyncio.timeout(deps.brief_timeout_s):
                short = await brief_page.write_brief(llm(state, "brief"), inp, final, usage, svgs)
            ws.write_json("visual/brief.json", short)
            css = _css(ws, "visual.css")
            pages = {"page.brief.html": brief_page.render_brief(inp, short, svgs, css + "\n" + _css(ws, "brief.css")),
                     "page.full.html": visual.render_page(inp, final, svgs, css, brief_page.switch_nav("full"))}
            errors = [e for html in pages.values() for e in validate_html(html, deps.max_bytes)]
            if errors:
                raise ValueError("; ".join(errors[:3]))
        except Exception as e:
            logger.warning("[brief] publishing the full page only: %s", e or type(e).__name__)
            events.emit(events.status("간결판을 만들지 못해 전체 페이지만 발행합니다"))
            return {"brief_ready": False, "usage": usage}
        for name, html in pages.items():
            ws.write_text(name, html)
        return {"brief_ready": True, "usage": usage}

    async def publish(state: PageState) -> PageState:
        ws = _ws(state, deps)
        ready = state.get("brief_ready")
        html = ws.read_text("page.brief.html" if ready else "page.html")
        full_html = ws.read_text("page.full.html") if ready else None
        meta_json = ws.read_json("page.meta.json") if ws.exists("page.meta.json") else {}
        title = (meta_json.get("title") or state["meta"]["TITLE"]).strip() if isinstance(meta_json, dict) else state["meta"]["TITLE"]
        summary = (meta_json.get("share_summary") or "") if isinstance(meta_json, dict) else ""
        events.emit(events.status("페이지를 발행합니다"))
        meeting_id = state["meeting"]["meetingId"]
        try:
            page = await deps.publisher(meeting_id, html, title, summary, full_html=full_html)
        except PublishError:
            raise
        except Exception as e:
            if not ready or not ws.exists("page.html"):  # 비즈니스 페이지는 두 화면이 한 벌이다
                raise
            logger.warning("[publish] retrying with the full page only: %s", e)
            page = await deps.publisher(meeting_id, ws.read_text("page.html"), title, summary)
        events.emit(events.status("페이지가 발행되었습니다"))
        return {"published": page.to_item()}

    async def fail(state: PageState) -> PageState:
        errors = state.get("validation_errors") or ["unknown"]
        msg = "페이지 발행에 실패했습니다: " + "; ".join(errors[:3])
        events.emit(events.error(msg, stage="assemble"))
        return {"failed": True, "stage_errors": [msg]}

    async def plan_visual(state: PageState) -> PageState:
        """시각 회의록: 리서치 결과까지 보고 페이지를 기획한다(인사이트와 동시에)."""
        ws = _ws(state, deps)
        usage: Dict[str, int] = {}
        events.emit(events.status("페이지 구성을 기획합니다 — 주제별 사실과 그림 설계"))
        plan = visual.normalize_plan(await visual.plan_page(llm(state, "plan"), _visual_inputs(ws, state), usage))
        ws.write_json("visual/plan.json", plan)
        return {"visual_plan": plan, "usage": usage}

    async def sources(state: PageState) -> PageState:
        """리서치 → (인사이트 ∥ 시각 회의록 기획). 한 노드 안에서 차례로 돈다."""
        found = await research(state)
        merged: PageState = {**state, **found}
        thought, planned = await asyncio.gather(insights(merged), plan_visual(merged))
        usage = merge_usage(merge_usage(found.get("usage"), thought.get("usage")), planned.get("usage"))
        return {**found, **thought, **planned, "usage": usage}

    g = StateGraph(PageState)
    for name, fn in [("prepare", prepare), ("analyze", analyze), ("sources", sources),
                     ("assemble", assemble), ("validate", validate), ("brief", brief), ("publish", publish), ("fail", fail),
                     ("business_study", business_study), ("business_research", business_research), ("business_compose", business_compose)]:
        g.add_node(name, fn)
    g.add_edge(START, "prepare")
    g.add_conditional_edges("prepare", lambda s: "business_study" if s.get("style") == business.STYLE else "analyze",
                            {"business_study": "business_study", "analyze": "analyze"})
    g.add_edge("business_study", "business_research")
    g.add_edge("business_research", "business_compose")
    g.add_edge("business_compose", "validate")
    g.add_edge("analyze", "sources")
    g.add_edge("sources", "assemble")
    g.add_edge("assemble", "validate")
    g.add_conditional_edges("validate", after_validate, {
        "brief": "brief", "assemble": "assemble", "business_compose": "business_compose", "publish": "publish", "fail": "fail"})
    g.add_edge("brief", "publish")
    g.add_edge("publish", END)
    g.add_edge("fail", END)
    return g.compile()
