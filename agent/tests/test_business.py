"""The business agent: its own stages, one text for both pages, evidence-only sources."""
import json

import pytest

from fakes import FakeChatModel, ai, tool_call
from runtime import business, business_page
from runtime import graph as G
from runtime.publish import BRIEF_URL, FULL_URL, page_style
from runtime.validator import validate_html
from test_graph import PAYLOAD, SVG, FakeSearch, Recorder, make_deps, run

BUSINESS = {**PAYLOAD, "meeting": {**PAYLOAD["meeting"], "style": "business"}}
SOURCE = "https://docs.aws.amazon.com/codedeploy/"
STUDY = {"terms": [{"term": "CodeDeploy", "variants": ["코드 디플로이"], "meaning": "배포 서비스"}],
         "parties": [{"name": "AWS", "role": "공급", "us": False}, {"name": "한빛", "role": "고객", "us": False}],
         "deals": [{"customer": "한빛", "opportunity": "배포 자동화"}],
         "topics": [{"title": "일정", "facts": ["금요일 마감"]}],
         "decided": [{"what": "금요일 마감", "why": ""}], "pending": [{"what": "예산", "needed": "견적", "impact": "착수 지연"}],
         "actions": [{"what": "견적 송부", "who": "", "due": "금요일"}],
         "research": [{"claim": "CodeDeploy 가격", "why": "견적", "query": "AWS CodeDeploy pricing"}]}
WRITTEN = {"headline": "<mark>금요일까지 견적을 보냅니다.</mark>", "takeaways": ["예산은 미정"], "background": ["경위 단락입니다."], "background_lines": ["견적 논의를 위해 모임"],
           "actions": [{"what": "견적 송부 <script>x</script>", "who": "", "due": "", "side": "us"},
                       {"what": "예산 회신", "who": "한빛", "due": "", "side": "them"}, {"what": "회의실 예약", "side": "?"}],
           "deals": [{"id": "d1", "customer": "한빛", "opportunity": "배포 자동화", "budget": "", "stage": "제안"}],
           "decided": [{"title": "금요일 마감", "detail": "자세한 이유입니다."}],
           "pending": [{"title": "예산", "needed": "견적", "detail": "착수가 늦어집니다."}],
           "numbers": [{"item": "예산", "value": "1억 원", "status": "wish", "note": "부가세 별도"}, {"item": "값 없는 항목", "value": "", "status": "fact"}],
           "asks": [{"party": "", "ask": "할인", "answer": "", "status": "open"}],
           "topics": [{"id": "t1", "title": "마감 합의", "lines": ["짧은 줄"], "paras": [{"lead": "경위", "text": "긴 설명입니다."}]}]}
STRATEGY = {"top": [{"lead": "견적 먼저", "text": "예산 논의의 기준"}],
            "deal_asks": [{"id": "d1", "ask": ["예산은 확보됐습니까?"]}],
            "priorities": [{"who": "AWS", "lead": "우리 쪽 우선순위", "text": "빠져야 함"}, {"who": "한빛", "lead": "빠른 착수", "text": "일정"}],
            "choices": [{"question": "예산 확정 시점", "options": [{"name": "지금", "gain": "빠름", "cost": "근거 부족"}, {"name": "견적 후", "gain": "근거", "cost": "일주일", "added": True}],
                         "pick": "견적 후", "why": "기준이 생깁니다.", "missing": "결재선", "basis": "예산 미정", "infer": True}],
            "risks": [{"lead": "근거 없는 위험", "text": "빠져야 함", "act": "", "basis": ""}, {"lead": "착수 지연", "text": "견적이 늦으면 밀림", "act": "금요일 전 송부", "basis": "금요일 마감"}],
            "next": {"ask": ["예산 한도는 얼마입니까?"], "prepare": [], "order": []}}


def js(obj):
    return ai(json.dumps(obj, ensure_ascii=False))


def models(**over):
    return {
        "study": FakeChatModel(responses=[js(STUDY)]),
        "research": FakeChatModel(responses=[
            ai("", [tool_call("web_search", {"query": "AWS CodeDeploy pricing"}, "s1")]),
            js({"references": [{"title": "CodeDeploy", "url": SOURCE, "verdict": "ok", "note": "일치"},
                               {"title": "지어낸 출처", "url": "https://example.com/made-up", "verdict": "ok", "note": ""}]})]),
        "strategy": FakeChatModel(responses=[js(STRATEGY)]), "write": FakeChatModel(responses=[js(WRITTEN)]),
        "figure": FakeChatModel(responses=[js({"title": "추진 일정", "kind": "timeline", "design": "두 단계", "caption": "금요일이 기준입니다."})]),
        "figure_check": FakeChatModel(responses=[js({"fixed": ["제목"], "title": "금요일이면 늦지 않음", "design": ""})]),
        "topic_figures": FakeChatModel(responses=[js({"figures": [{"id": "t1", "kind": "gantt", "design": "마감 띠", "caption": "틀린 캡션"}]})]),
        "topic_figures_check": FakeChatModel(responses=[js({"figures": [{"id": "t1", "kind": "gantt", "design": "마감 띠", "caption": "주제 그림 설명입니다."},
                                                                         {"id": "t9", "kind": "tree", "design": "없는 주제", "caption": ""}]})]),
        "deadline": FakeChatModel(responses=[js({"hints": [{"n": 0, "date": "목요일", "why": "마감 전날"}, {"n": 9, "date": "없는 할 일", "why": ""}, {"n": 1, "date": "", "why": "날짜 없음"}]})]),
        "draw": FakeChatModel(responses=[ai(SVG), ai(SVG), ai(SVG)]),
        "review": FakeChatModel(responses=[js({"fixes": [{"path": "strategy.risks.0.lead", "problem": "근거 없음", "text": ""}]})]),
        **over}


async def test_business_style_runs_its_own_agent_and_publishes_both_pages(tmp_path):
    pub = Recorder()
    customs, updates = await run(make_deps(tmp_path, models(), publisher=pub, web_search=FakeSearch()), BUSINESS)
    assert [list(u)[0] for u in updates] == ["prepare", "business_study", "business_research", "business_compose", "validate", "publish"]
    short, full = pub.calls[0][1], pub.full[0]
    assert not validate_html(short) and not validate_html(full)
    assert page_style(short) == page_style(full) == "business" and FULL_URL in short and BRIEF_URL in full
    for html in (short, full):
        assert "금요일이면 늦지 않음" in html and "추진 일정" not in html and "금요일이 기준입니다." in html
        assert html.count("<svg") == (3 if html is full else 2) and "견적 송부" in html and "<script" not in html and "견적 먼저" in html
        order = [html.index(f'id="{i}"') for i in ("key", "background", "attendees", "topics", "status", "actions", "deals", "strategy", "figure")]
        assert order == sorted(order)  # 배경 → 참석자 → 논의 → 결론 → 액션 아이템, 분석은 그 뒤
        assert "<b>미확인</b> 확대 가능성 · 예산 · 결정권자 · 고객 내 지지자 · 경쟁·대안 · 고객 일정" in html and "예산은 확보됐습니까?" in html
        assert html.index("고객·파트너 <span") < html.index("예산 회신") < html.index("담당 쪽 확인 필요") < html.index("회의실 예약")
        assert "담당 미정" in html and "목요일 · 마감 전날" in html and "없는 할 일" not in html and "날짜 없음" not in html
    assert "견적 논의를 위해 모임" in short and "견적 논의를 위해 모임" not in full
    assert SOURCE in full and "made-up" not in full  # 검색 결과에 없던 주소는 버린다
    assert "주제 그림 설명입니다." in full and 'class="talk drawn"' in full and "주제 그림 설명입니다." not in short  # 주제별 그림은 자세히에만
    assert "값 없는 항목" not in full and "제안·희망" in full
    assert '<details class="fold" open>' in short and '<details class="fold" open>' in full  # 외부 자료 확인은 펼친 채로 연다
    for name in ("numbers", "asks", "topics", "refs"):  # 간결판도 항목은 모두 있고 값만 짧다
        assert f'id="{name}"' in full and f'id="{name}"' in short
    assert "금요일 마감" in short and "짧은 줄" in short and "부가세 별도" in full and "부가세 별도" not in short
    assert "우리 쪽 우선순위" not in full and "빠른 착수" in full
    for detail in ("경위 단락입니다.", "자세한 이유입니다.", "긴 설명입니다.", "예산 확정 시점", "착수 지연", "예산 한도는 얼마입니까?"):
        assert detail in full and detail not in short.replace("필요한 것", "")
    assert full.count('class="pick"') == 1 and "추가 대안" in full
    assert "근거 없는 위험" not in full  # 검토가 비운 판단은 빠진다
    assert pub.calls[0][3].startswith("금요일까지 견적을 보냅니다.")
    assert "error" not in [c["phase"] for c in customs]


async def test_business_page_survives_missing_figure_research_and_review(tmp_path):
    pub = Recorder()
    broken = models(figure=FakeChatModel(responses=[RuntimeError("x")]), review=FakeChatModel(responses=[RuntimeError("x")]),
                    deadline=FakeChatModel(responses=[RuntimeError("x")]), topic_figures=FakeChatModel(responses=[RuntimeError("x")]))
    await run(make_deps(tmp_path, broken, publisher=pub), BUSINESS)  # 웹 검색 없음
    assert "<svg" not in pub.calls[0][1] and 'id="refs"' not in pub.calls[0][1] and "견적 먼저" in pub.calls[0][1]


async def test_business_validation_retry_drops_the_figure(tmp_path, monkeypatch):
    real, calls = G.validate_html, []

    def flaky(html, max_bytes=1_500_000):
        calls.append(1)
        return ["bad svg"] if len(calls) == 1 else real(html, max_bytes)
    monkeypatch.setattr(G, "validate_html", flaky)
    pub = Recorder()
    await run(make_deps(tmp_path, models(), publisher=pub), BUSINESS)
    assert len(pub.calls) == 1 and "<svg" not in pub.calls[0][1] + pub.full[0] and "견적 먼저" in pub.full[0]


async def test_writer_is_asked_again_when_it_drops_topics_or_todos(tmp_path):
    write = FakeChatModel(responses=[js({**WRITTEN, "topics": [], "actions": []}), js(WRITTEN)])
    pub = Recorder()
    await run(make_deps(tmp_path, models(write=write), publisher=pub), BUSINESS)
    assert len(write.calls) == 2 and "할 일(actions)" in write.calls[1][1].content and len(pub.calls) == 1


@pytest.mark.parametrize("name,us", [("AWS", True), ("AWS 어카운트 팀", True), ("아마존 웹 서비스", True), ("AWS 파트너사", False), ("LAWSON", False), ("한빛", False), (None, False)])
def test_our_company_is_always_aws(name, us):
    assert business.is_us(name) is us


def test_study_marks_our_side_and_keeps_only_customer_deals():
    study = business.normalize_study({"parties": STUDY["parties"], "deals": [{"customer": "AWS"}, {"customer": "한빛", "id": "x"}, {"customer": ""}]})
    assert [p["us"] for p in study["parties"]] == [True, False]
    assert study["deals"] == [{"customer": "한빛", "id": "d1"}]


def test_empty_sections_are_left_out():
    inp = business.v.VisualInputs(meta={k: "x" for k in ("TITLE", "DATE", "START", "END", "DURATION", "MEETING_ID", "GENERATED_AT", "MODEL_ID")},
                                  analysis={}, transcript="", terms_block="")
    for full in (False, True):
        html = business_page.render(inp, {"headline": "결과"}, "", full=full)
        assert not validate_html(html)
        for name in ("deals", "strategy", "numbers", "asks", "figure", "refs", "status"):
            assert f'id="{name}"' not in html
        assert "회의에서 정한 할 일이 없습니다." in html


@pytest.mark.parametrize("name", ["study", "research", "figure", "strategy", "write", "review", "deadline", "figure_check", "topic_figures", "topic_figures_check"])
def test_business_prompts_load(name):
    text = business.system(f"business/{name}")
    assert "비즈니스 미팅 전문 에이전트" in text and "이 단계" in text


async def test_slow_topic_figures_do_not_hold_the_page(monkeypatch):
    async def draw(llm, inp, job, usage):
        await business.asyncio.sleep(0 if job["key"] == "t1" else 30)
        return SVG
    monkeypatch.setattr(business.v, "draw_one", draw)
    monkeypatch.setattr(business, "TOPIC_DRAW_TIMEOUT_S", 0.05)
    plan = js({"figures": [{"id": k, "design": "띠", "caption": k} for k in ("t1", "t2")]})
    inp = business.v.VisualInputs(meta={k: "x" for k in ("TITLE", "DATE", "START", "END", "DURATION")}, analysis={}, transcript="", terms_block="")
    out = await business.draw_topics(lambda stage: FakeChatModel(responses=[plan]), inp, {"topics": [{"id": "t1"}, {"id": "t2"}]}, [], {}, {})
    assert list(out) == ["t1"]


SCHEDULE = {"title": "한빛 견적 회의", "invitees": ["김민수 책임", "Lee, Seoyeon (seoyeon@)", "jw.yang@doosan.com jw.yang@", "김민수 책임", " ", 3], "purpose": "견적 범위 합의 <b>"}
PEOPLE = [{"name": "김민수", "org": "한빛", "role": "구매", "present": True}, {"name": "이서연", "invitee": "Lee, Seoyeon", "org": "AWS", "present": True},
          {"name": "박지훈", "org": "AWS", "role": "", "present": True},
          {"name": "최대표", "org": "한빛", "role": "결재", "present": False}]


async def test_attendees_separate_invited_from_confirmed(tmp_path):
    parties = [{**STUDY["parties"][0], "present": True}, {**STUDY["parties"][1], "name": "언급만 된 회사", "present": False}]
    m = models(study=FakeChatModel(responses=[js({**STUDY, "people": PEOPLE, "parties": parties})]))
    pub = Recorder()
    await run(make_deps(tmp_path, m, publisher=pub), {**BUSINESS, "meeting": {**BUSINESS["meeting"], "schedule": SCHEDULE}})
    for html in (pub.calls[0][1], pub.full[0]):
        block = html[html.index('id="attendees"'):].split("</section>")[0]
        assert '<dt>참석 예정자</dt><dd>김민수 책임 <span class="count">(한빛)</span> · Lee, Seoyeon <span class="count">(이서연, AWS)</span> · jw.yang</dd>' in block
        assert '<dt>참석 확인</dt><dd>박지훈 <span class="count">(AWS)</span></dd>' in block
        assert "<dt>참석 조직</dt><dd>AWS</dd>" in block and "최대표" not in block and "@" not in block and "doosan.com" not in html and "언급만 된 회사" not in block
    for stage in ("study", "write"):  # 초대 목적은 배경의 재료다
        assert "견적 범위 합의" in m[stage].calls[0][1].content and "doosan.com" in m[stage].calls[0][1].content
    assert "견적 범위 합의" not in str(m["research"].calls)  # 외부 검색 단계에는 초대 내용을 주지 않는다


async def test_attendees_without_schedule_or_names(tmp_path):
    pub = Recorder()
    await run(make_deps(tmp_path, models(), publisher=pub), BUSINESS)
    assert "확인된 참석자가 없습니다" in pub.calls[0][1] and "참석 예정자" not in pub.calls[0][1]
