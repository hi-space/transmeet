"""The business-meeting agent: its own reading of the meeting, from analysis to layout.

study → research → (strategy ∥ write) → (review ∥ deadline ∥ figure) → render (`business_page.py`)

It shares only content-neutral machinery with the technical page (`visual.py`): model calls, SVG
drawing, validation and publishing. The writer gives every item a short and a detailed value, so
the brief and the full page come from one text and cannot disagree.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
from datetime import date
from typing import Any, Callable, Dict, List, Optional

from langchain_core.messages import ToolMessage

from . import events
from . import visual as v
from .meta import schedule_block
from .stage import run_stage

logger = logging.getLogger(__name__)

STYLE = "business"
COMPANY = "AWS"  # 우리 회사. 프롬프트에도 같은 말이 있다(business/base.md)
RESEARCH_ITERATIONS = 14
VERDICTS = ("ok", "diff", "info")
FIGURE_KEYS = ("overview-wide", "overview-tall")


def system(*names: str) -> str:
    return "\n\n".join(v._prompt(n) for n in ("business/base", *names))


def _study_block(study: Dict[str, Any]) -> str:
    facts = {k: x for k, x in study.items() if k not in ("terms", "research")}
    return f"### 회의 분석 (study.json)\n```json\n{v._dump(facts)}\n```"


def _refs_block(refs: List[Dict[str, Any]]) -> str:
    return "### 조사 결과\n" + (f"```json\n{v._dump(refs)}\n```" if refs else "(없음)")


def is_us(name: Any) -> bool:
    return bool(re.match(rf"\s*(?:{COMPANY}(?![A-Za-z])|아마존\s*웹\s*서비스|Amazon Web Services)(?!.*(?:파트너|고객))", str(name or ""), re.I))


def normalize_study(data: Dict[str, Any]) -> Dict[str, Any]:
    """우리 쪽 표시와 사업 현황의 id 를 맞춘다. 모델이 AWS 를 빠뜨리면 판단이 고객 편으로 뒤집힌다."""
    data["parties"] = [{**p, "us": p.get("us") is True or is_us(p.get("name"))} for p in v._dicts(data.get("parties"))]
    deals = [d for d in v._dicts(data.get("deals")) if str(d.get("customer") or "").strip() and not is_us(d["customer"])][:3]
    data["deals"] = [{**d, "id": f"d{i}"} for i, d in enumerate(deals, start=1)]
    return data


async def study_meeting(llm, inp: v.VisualInputs, usage: Dict[str, int]) -> Dict[str, Any]:
    head = f"미팅: {inp.meta['TITLE']} · {inp.meta['DATE']} {inp.meta['START']}–{inp.meta['END']} ({inp.meta['DURATION']})"
    data = await v._call_json(llm, system("business/study"), "\n\n".join(x for x in (head, schedule_block(inp.schedule), v._transcript(inp)) if x), usage)
    data = v.normalize_plan(data)  # 주제 id 가 없거나 겹치면 본문과 이어지지 않는다
    data["terms"] = v._dicts(data.get("terms"))
    return normalize_study(data)


async def research(llm, inp: v.VisualInputs, study: Dict[str, Any], tool, usage: Dict[str, int]) -> List[Dict[str, Any]]:
    """공개 정보 조사. 검색 결과에 실제로 나온 `https` 주소만 남긴다."""
    targets = v._dicts(study.get("research"))[:6]
    if not targets or tool is None:
        return []
    events.emit(events.status(f"판단에 필요한 외부 사실 {len(targets)}개를 찾습니다"))
    res = await run_stage(
        name="business-research", llm=llm, system_prompt=system("business/research"),
        user_prompt=f"조사일: {inp.meta.get('RESEARCH_DATE', '')}\n\n### 조사 대상\n```json\n{v._dump(targets)}\n```",
        tools=[tool], max_iterations=RESEARCH_ITERATIONS, stream_text=False)
    for k, n in res.usage.items():
        usage[k] = usage.get(k, 0) + n
    try:
        found = v._dicts(v.parse_json(res.final_text).get("references"))
    except (ValueError, AttributeError) as e:  # 조사 없이도 페이지는 나간다
        logger.warning("[business] unusable research output: %s", e)
        return []
    seen = "\n".join(str(m.content) for m in res.messages if isinstance(m, ToolMessage))
    return [r for r in found if str(r.get("url", "")).startswith("https://") and r["url"] in seen and r.get("verdict") in VERDICTS]


async def judge(llm, inp: v.VisualInputs, study: Dict[str, Any], refs: List[Dict[str, Any]], usage: Dict[str, int]) -> Dict[str, Any]:
    user = f"{v._head(inp)}\n\n{_study_block(study)}\n\n{_refs_block(refs)}\n\n{v._transcript(inp)}"
    return await v._call_json(llm, system("page_tone", "business/strategy"), user, usage)


def write_errors(study: Dict[str, Any], written: Dict[str, Any]) -> List[str]:
    errors = [] if str(written.get("headline") or "").strip() else ["headline 이 비었습니다"]
    want, got = ([str(t.get("id")) for t in v._dicts(d.get("topics"))] for d in (study, written))
    if want != got:
        errors.append(f"topics 의 id 가 분석과 다릅니다: 분석 {want}, 본문 {got}")
    want, got = ([str(d.get("id")) for d in v._dicts(x.get("deals"))] for x in (study, written))
    if want != got:
        errors.append(f"deals 의 id 가 분석과 다릅니다: 분석 {want}, 본문 {got}")
    for key, name in (("actions", "할 일"), ("decided", "정해진 것"), ("pending", "정할 것")):
        if v._dicts(study.get(key)) and not v._dicts(written.get(key)):
            errors.append(f"분석에 있는 {name}({key})이 본문에 없습니다")
    return errors


async def write(llm, inp: v.VisualInputs, study: Dict[str, Any], usage: Dict[str, int]) -> Dict[str, Any]:
    sys_prompt = system("page_tone", "business/write")
    user = f"{v._head(inp)}\n\n{_study_block(study)}\n\n{v._transcript(inp)}"
    data = await v._call_json(llm, sys_prompt, user, usage)
    errors = write_errors(study, data)
    if not errors:
        return data
    logger.warning("[business] asking the writer again: %s", errors)
    retry = f"{user}\n\n### 직전 출력\n```json\n{v._dump(data)}\n```\n\n아래 문제를 고쳐 JSON 전체를 다시 출력하세요.\n" + "\n".join(f"- {e}" for e in errors)
    data = await v._call_json(llm, sys_prompt, retry, usage)
    errors = write_errors(study, data)
    if errors:
        raise ValueError("비즈니스 본문을 만들지 못했습니다: " + "; ".join(errors[:3]))
    return data


async def draw_figure(llm_for: v.LlmFor, inp: v.VisualInputs, study: Dict[str, Any], refs: List[Dict[str, Any]],
                      strategy: Dict[str, Any], usage: Dict[str, int]) -> Dict[str, Any]:
    """가장 중요한 판단의 근거를 보이는 그림 한 장을 넓은 판·세로 판으로 그린다. 실패해도 페이지는 그림 없이 나간다."""
    try:
        facts = (f"{v._head(inp)}\n\n### 전략 판단 (strategy)\n```json\n{v._dump(strategy)}\n```\n\n"
                 f"{_refs_block(refs)}\n\n{_study_block(study)}\n\n{v._transcript(inp)}")
        plan = await v._call_json(llm_for("figure"), system("page_tone", "business/figure"), facts, usage)
        checked = await v._call_json(llm_for("figure_check"), system("page_tone", "business/figure_check"),
                                     f"### 그림 설계\n```json\n{v._dump(plan)}\n```\n\n{facts}", usage)
        fixed = checked.get("fixed")
        # 고친 내용에는 회의 내용이 들어 있어 건수만 남긴다
        logger.info("[business] figure plan fixes: %d", len(fixed) if isinstance(fixed, list) else 0)
        plan = {**plan, **{k: x for k, x in checked.items() if x}}
        brief = f"{plan.get('title', '')} ({plan.get('kind', '')})\n답할 질문: {plan.get('question', '')}\n설계: {plan.get('design', '')}\n제목은 페이지가 따로 보여 주므로 그림 안에 넣지 않습니다. 번호 지점은 없습니다. 번호 원을 그리지 않습니다."
        jobs = [{"key": k, "kind": k, "figure_kind": plan.get("kind", ""), "reference_kinds": plan.get("reference_kinds", []), "brief": brief}
                for k in FIGURE_KEYS]
        drawn = await asyncio.gather(*(v.draw_one(llm_for("draw"), inp, j, usage) for j in jobs), return_exceptions=True)
    except Exception as e:
        logger.warning("[business] figure failed: %s", e)
        return {}
    svgs = {}
    for key, svg in zip(FIGURE_KEYS, drawn):
        if isinstance(svg, BaseException):
            logger.warning("[business] figure %s failed: %s", key, svg)
        elif svg:
            svgs[key] = svg
    events.emit(events.status("그림을 그렸습니다" if svgs else "그림을 그리지 못해 글로만 만듭니다"))
    return {"title": str(plan.get("title") or "한눈에 보기"), "caption": str(plan.get("caption") or ""), "svgs": svgs}


TOPIC_DRAW_TIMEOUT_S = 240.0


async def draw_topics(llm_for: v.LlmFor, inp: v.VisualInputs, study: Dict[str, Any], refs: List[Dict[str, Any]],
                      strategy: Dict[str, Any], usage: Dict[str, int]) -> Dict[str, Dict[str, str]]:
    """자세히의 주제별 설명 옆에 놓을 그림. {주제 id: {svg, caption}}. 그려서 이해되는 주제만 고르고, 실패한 그림은 뺀다."""
    facts = (f"{v._head(inp)}\n\n### 전략 판단 (strategy)\n```json\n{v._dump({'top': strategy.get('top')})}\n```\n\n"
             f"{_refs_block(refs)}\n\n{_study_block(study)}\n\n{v._transcript(inp)}")
    ids = {str(tp.get("id")) for tp in v._dicts(study.get("topics"))}
    plan = await v._call_json(llm_for("topic_figures"), system("page_tone", "business/topic_figures"), facts, usage)
    if not v._dicts(plan.get("figures")):
        return {}
    plan = await v._call_json(llm_for("topic_figures_check"), system("page_tone", "business/topic_figures_check"),
                              f"### 그림 설계\n```json\n{v._dump(plan)}\n```\n\n{facts}", usage)
    figs = {str(f.get("id")): f for f in v._dicts(plan.get("figures")) if str(f.get("id")) in ids and str(f.get("design") or "").strip()}
    gate = asyncio.Semaphore(v.MAX_PARALLEL_DRAWS)

    async def one(key: str, f: Dict[str, Any]) -> str:
        brief = f"주제 그림 ({f.get('kind', '')})\n답할 질문: {f.get('question', '')}\n설계: {f['design']}\n번호 지점은 없습니다. 번호 원을 그리지 않습니다."
        async with gate:
            return await v.draw_one(llm_for("draw"), inp, {"key": key, "kind": "topic", "figure_kind": f.get("kind", ""),
                                                          "reference_kinds": f.get("reference_kinds", []), "brief": brief}, usage)
    if not figs:
        return {}
    tasks = {k: asyncio.create_task(one(k, f)) for k, f in figs.items()}
    try:
        await asyncio.wait(tasks.values(), timeout=TOPIC_DRAW_TIMEOUT_S)
    finally:  # 늦는 그림은 기다리지 않고 완성된 것만 쓴다
        for task in tasks.values():
            task.cancel()
    drawn = await asyncio.gather(*tasks.values(), return_exceptions=True)
    for key, svg in zip(figs, drawn):
        if isinstance(svg, BaseException):
            logger.warning("[business] topic figure %s failed: %s", key, svg or type(svg).__name__)
    return {k: {"svg": svg, "caption": str(f.get("caption") or "")} for (k, f), svg in zip(figs.items(), drawn) if isinstance(svg, str) and svg}


async def review(llm, inp: v.VisualInputs, study: Dict[str, Any], refs: List[Dict[str, Any]], final: Dict[str, Any],
                 usage: Dict[str, int]) -> List[Dict[str, Any]]:
    flags = "\n".join(v.tone_flags(final)) or "(없음)"
    user = (f"{v._head(inp)}\n\n### 자동 검사\n{flags}\n\n### 본문과 전략 판단\n```json\n{v._dump(final)}\n```\n\n"
            f"{_study_block(study)}\n\n{_refs_block(refs)}\n\n{v._transcript(inp)}")
    data = await v._call_json(llm, system("page_tone", "business/review"), user, usage)
    return v._dicts(data.get("fixes"))


async def suggest_due(llm, inp: v.VisualInputs, study: Dict[str, Any], actions: Any, usage: Dict[str, int]) -> Dict[int, str]:
    """기한이 빈 할 일의 제안 기한. 본문과 함께 시키면 자주 빠뜨려서 따로 묻는다. {할 일 위치: 글}"""
    todo = {i: a for i, a in enumerate(v._dicts(actions)) if not str(a.get("due") or "").strip()}
    if not todo:
        return {}
    day = inp.meta["DATE"]
    try:
        day += f" ({'월화수목금토일'[date.fromisoformat(day).weekday()]}요일)"
    except ValueError:
        pass
    listed = [{"n": i, "what": a.get("what"), "who": a.get("who")} for i, a in todo.items()]
    user = f"회의일: {day}\n\n### 기한이 빈 할 일\n```json\n{v._dump(listed)}\n```\n\n{_study_block(study)}"
    try:
        data = await v._call_json(llm, system("business/deadline"), user, usage)
    except Exception as e:  # 제안이 없어도 페이지는 나간다
        logger.warning("[business] no suggested deadlines: %s", e)
        return {}
    out = {}
    for h in v._dicts(data.get("hints")):
        text = " · ".join(str(h[k]).strip() for k in ("date", "why") if str(h.get(k) or "").strip())
        if h.get("n") in todo and str(h.get("date") or "").strip():
            out[h["n"]] = text
    return out


async def compose(llm_for: v.LlmFor, inp: v.VisualInputs, study: Dict[str, Any], refs: List[Dict[str, Any]],
                  usage: Dict[str, int], save: Optional[Callable[[str, Any], None]] = None) -> Dict[str, Any]:
    """검토까지 끝난 페이지 내용. `figure.svgs` 를 빼면 전부 글이다."""
    events.emit(events.status("전략 판단과 본문을 씁니다"))
    strategy, written = await asyncio.gather(
        judge(llm_for("strategy"), inp, study, refs, usage), write(llm_for("write"), inp, study, usage))
    final = {**written, "people": v._dicts(study.get("people")), "parties": v._dicts(study.get("parties")), "strategy": strategy}
    if save:
        save("business/draft.json", final)
    events.emit(events.status("판단의 근거를 회의 기록과 대조하고 그림을 그립니다"))
    fixes, hints, figure, topic_figures = await asyncio.gather(
        review(llm_for("review"), inp, study, refs, final, usage),
        suggest_due(llm_for("deadline"), inp, study, final.get("actions"), usage),
        draw_figure(llm_for, inp, study, refs, strategy, usage),
        draw_topics(llm_for, inp, study, refs, strategy, usage), return_exceptions=True)
    if isinstance(topic_figures, BaseException):  # 주제별 그림이 없어도 페이지는 나간다
        logger.warning("[business] topic figures failed: %s", topic_figures)
        topic_figures = {}
    if isinstance(fixes, BaseException):  # 검토가 실패해도 쓴 본문으로 발행한다
        logger.warning("[business] review failed, publishing unreviewed text: %s", fixes)
        fixes = []
    final = json.loads(json.dumps(final))
    events.emit(events.status(f"검토에서 {v.apply_fixes(final, fixes)}곳을 고쳤습니다"))
    if isinstance(hints, dict):
        final["actions"] = [{**a, "due_hint": hints.get(i, "")} for i, a in enumerate(v._dicts(final.get("actions")))]
    return {**final, "references": refs, "figure": figure if isinstance(figure, dict) else {}, "topic_figures": topic_figures}
