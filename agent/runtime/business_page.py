"""Layout of the business page. One content dict → the brief page (opens first) and the full page.

The minutes come first: result in one line → background → attendees → topics discussed → conclusions → to-dos.
Then the analysis: deal status → strategy → the figure that shows why → terms, requests and sources. The brief page
has every section too, in short values; it only leaves out the detailed reasoning. Sections without content are left out.
"""
from __future__ import annotations

import html as html_lib
import re
from typing import Any, Dict, List, Tuple

from . import visual as v
from .brief import switch_nav
from .business import COMPANY, is_us

NUMBER_STATUS = {"agreed": ("ok", "확정"), "talking": ("diff", "협의 중"), "wish": ("na", "제안·희망"), "fact": ("na", "현황")}
ASK_STATUS = {"yes": ("ok", "수락"), "part": ("diff", "조건부"), "no": ("diff", "거절"), "open": ("na", "답변 전")}
VERDICT = {"ok": ("ok", "일치"), "diff": ("diff", "다름"), "info": ("na", "참고")}
DEAL_FIELDS = (("opportunity", "사업 기회"), ("expansion", "확대 가능성"), ("stage", "단계"), ("budget", "예산"), ("decider", "결정권자"),
               ("supporter", "고객 내 지지자"), ("competition", "경쟁·대안"), ("timeline", "고객 일정"))
SIDES = (("us", f"우리({COMPANY})"), ("them", "고객·파트너"), ("", "담당 쪽 확인 필요"))
INFER = '<span class="badge na">추정</span>'


def _has(x: Dict[str, Any], key: str) -> bool:
    return bool(str(x.get(key) or "").strip())


def _items(value: Any, key: str) -> List[Dict[str, Any]]:
    """`key` 가 빈 항목은 검토가 뺀 것이다."""
    return [x for x in v._dicts(value) if _has(x, key)]


def _badge(table: Dict[str, Tuple[str, str]], status: Any) -> str:
    cls, label = table.get(str(status), ("", ""))
    return f'<span class="badge {cls}">{label}</span>' if label else ""


def _note(label: str, value: Any) -> str:
    head = f"<b>{label}</b> " if label else ""
    return f'<p class="note">{head}{v.t(value)}</p>' if str(value or "").strip() else ""


def _due(a: Dict[str, Any]) -> str:
    if _has(a, "due"):
        return v.t(a["due"])
    return "기한 미정" + (f'<p class="note"><span class="badge na">제안</span> {v.t(a["due_hint"])}</p>' if _has(a, "due_hint") else "")


def _background(w: Dict[str, Any], full: bool) -> str:
    paras = v.narrative(w.get("background"))
    return paras if full else v.ul(w.get("background_lines")) or paras


def _attendees(inp: v.VisualInputs, w: Dict[str, Any]) -> str:
    """초대 명단은 '예정자', 발언으로 참석이 분명한 사람만 '확인'. 언급만 된 사람은 넣지 않는다."""
    def person(shown: str, p: Dict[str, Any]) -> str:
        """이름과 회사만. 초대 이름이 본문 이름과 다르면 본문 이름도 적어 서로 이어지게 한다."""
        name = str(p.get("name") or "").strip()
        about = ", ".join(v.t(x) for x in (name if name not in shown else "", p.get("org")) if x)
        if _has(p, "org"):  # 회사를 알면 메일 도메인은 필요 없다
            shown = re.sub(r" \([\w-]+(?:\.[\w-]+)+\)$", "", shown)
        return html_lib.escape(shown) + (f' <span class="count">({about})</span>' if about else "")

    # 초대장은 `Kim, Minsu`, 본문은 `김민수` 일 수 있어 분석이 적어 준 `invitee` 를 먼저 본다
    def same(invited: str, p: Dict[str, Any]) -> bool:
        name = str(p["name"]).strip()
        return invited in (name, str(p.get("invitee") or "").strip()) or name in re.split(r"[\s()/·\[\]]+", invited)

    people = [p for p in _items(w.get("people"), "name") if p.get("present") is True]
    invited = inp.schedule.get("invitees") or []
    expected = [person(n, next((p for p in people if same(n, p)), {})) for n in invited]
    others = [person(str(p["name"]).strip(), p) for p in people if not any(same(n, p) for n in invited)]
    orgs = [v.t(p["name"]) for p in _items(w.get("parties"), "name") if p.get("present") is True]
    rows = "".join(f"<div><dt>{name}</dt><dd>{' · '.join(values)}</dd></div>" for name, values in
                   (("참석 예정자", expected), ("참석 확인", others), ("참석 조직", orgs)) if values)
    return f'<dl class="facts">{rows}</dl>' if rows else '<p class="hint">회의 정보와 대화에서 확인된 참석자가 없습니다.</p>'


def _deals(w: Dict[str, Any]) -> str:
    """고객마다 사업 현황. 모르는 칸은 지우지 않고 모아서 보여 준다 — 다음에 물을 것이기 때문이다."""
    strategy = w.get("strategy") if isinstance(w.get("strategy"), dict) else {}
    asks = {str(x.get("id")): x.get("ask") for x in v._dicts(strategy.get("deal_asks"))}
    out = ""
    for d in _items(w.get("deals"), "customer"):
        rows = "".join(f"<div><dt>{name}</dt><dd>{v.t(d[key])}</dd></div>" for key, name in DEAL_FIELDS if _has(d, key))
        unknown = " · ".join(name for key, name in DEAL_FIELDS if not _has(d, key))
        ask = v.ul(asks.get(str(d.get("id"))))
        out += (f'<article class="deal"><h3>{v.t(d["customer"])}</h3><dl>{rows}</dl>'
                + (f'<p class="unknown"><b>미확인</b> {unknown}</p>' if unknown else "")
                + (f'<div class="deal-ask"><h4>다음에 물어볼 것</h4>{ask}</div>' if ask else "") + "</article>")
    return out


def _actions(w: Dict[str, Any]) -> str:
    items, rows = _items(w.get("actions"), "what"), ""
    side = lambda a: a.get("side") if a.get("side") in ("us", "them") else ""  # noqa: E731
    for key, name in SIDES:
        group = [a for a in items if side(a) == key]
        rows += f'<tr class="side"><th colspan="3" scope="colgroup">{name} <span class="count">{len(group)}건</span></th></tr>' if group else ""
        rows += "".join(f'<tr><td>{v.t(a["what"])}</td><td>{v.t(a.get("who")) or "담당 미정"}</td><td>{_due(a)}</td></tr>' for a in group)
    return ('<table class="actions"><thead><tr><th>할 일</th><th>담당</th><th>기한</th></tr></thead>'
            f"<tbody>{rows}</tbody></table>") if rows else '<p class="hint">회의에서 정한 할 일이 없습니다.</p>'


def _status(w: Dict[str, Any], full: bool) -> str:
    detail = lambda x: _note("", x.get("detail")) if full else ""  # noqa: E731
    done = "".join(f'<li>{v.t(x["title"])}{detail(x)}</li>' for x in _items(w.get("decided"), "title"))
    todo = "".join(f'<li>{v.t(x["title"])}{_note("필요한 것", x.get("needed"))}{detail(x)}</li>' for x in _items(w.get("pending"), "title"))
    if not done and not todo:
        return ""
    col = lambda cls, sec, name, lis: (  # noqa: E731
        f'<div class="{cls}" data-section="{sec}"><h3>{name}</h3>' + (f"<ul>{lis}</ul>" if lis else '<p class="hint">없음</p>') + "</div>")
    return f'<div class="pair">{col("done", "decisions", "정해진 것", done)}{col("todo", "open-questions", "아직 정할 것", todo)}</div>'


def _choice(c: Dict[str, Any]) -> str:
    pick = str(c.get("pick") or "").strip()
    rows = ""
    for o in _items(c.get("options"), "name"):
        picked = bool(pick) and str(o["name"]).strip() == pick
        tag = ('<span class="badge ok">추천</span>' if picked else "") + ('<span class="badge na">추가 대안</span>' if o.get("added") is True else "")
        row_cls = ' class="pick"' if picked else ""
        rows += f'<tr{row_cls}><td>{v.t(o["name"])}{tag}</td><td>{v.t(o.get("gain"))}</td><td>{v.t(o.get("cost"))}</td></tr>'
    table = ('<table class="options"><thead><tr><th>선택지</th><th>얻는 것</th><th>감수할 것</th></tr></thead>'
             f"<tbody>{rows}</tbody></table>") if rows else ""
    return (f'<article class="choice"><h4>{v.t(c["question"])}{INFER if c.get("infer") is True else ""}</h4>{table}'
            + _note("추천 이유" if pick else "아직 추천하지 않는 이유", c.get("why"))
            + _note("더 확인할 것", c.get("missing")) + _note("근거", c.get("basis")) + "</article>")


def _views(title: str, items: Any) -> str:
    lis = ""
    for x in _items(items, "lead"):
        who = f'<span class="who">{v.t(x["who"])}</span> ' if _has(x, "who") else ""
        lis += (f'<li><b>{who}{v.t(x["lead"])}</b>{INFER if x.get("infer") is True else ""}<div>{v.t(x.get("text"))}</div>'
                + _note("대응", x.get("act")) + _note("근거", x.get("basis")) + "</li>")
    return f'<div class="view"><h3>{title}</h3><ul>{lis}</ul></div>' if lis else ""


def _strategy(s: Dict[str, Any]) -> str:
    top = "".join(f'<li><b>{v.t(x["lead"])}</b><div>{v.t(x.get("text"))}</div></li>' for x in _items(s.get("top"), "lead"))
    return f'<ol class="top">{top}</ol>' if top else ""


def _stakes(s: Dict[str, Any]) -> str:
    rivals = [x for x in v._dicts(s.get("priorities")) if not is_us(x.get("who"))]
    views = _views("상대의 우선순위", rivals) + _views("위험", s.get("risks")) + _views("기회", s.get("chances"))
    return f'<div class="views">{views}</div>' if views else ""


def _next(s: Dict[str, Any]) -> str:
    plan = s.get("next") if isinstance(s.get("next"), dict) else {}
    cols = "".join(f"<div><h4>{name}</h4>{body}</div>" for key, name in
                   (("ask", "먼저 확인할 질문"), ("prepare", "준비할 자료"), ("order", "제안할 순서")) if (body := v.ul(plan.get(key))))
    return f'<div class="next">{cols}</div>' if cols else ""


def _numbers(w: Dict[str, Any], full: bool) -> str:
    rows = "".join(f'<li><span>{v.t(x["item"])}</span><div><b>{v.t(x.get("value"))}</b>{_badge(NUMBER_STATUS, x.get("status"))}'
                   + (_note("", x.get("note")) if full else "") + "</div></li>" for x in _items(w.get("numbers"), "item") if _has(x, "value"))
    return f'<ul class="nums">{rows}</ul>' if rows else ""


def _asks(w: Dict[str, Any]) -> str:
    rows = ""
    for x in _items(w.get("asks"), "ask"):
        who = f'<span class="who">{v.t(x["party"])}</span> ' if _has(x, "party") else ""
        rows += (f'<li><div>{who}{v.t(x["ask"])}</div><div>{_badge(ASK_STATUS, x.get("status"))} {v.t(x.get("answer"))}</div></li>')
    return f'<ul class="rows asks">{rows}</ul>' if rows else ""


def _figure(w: Dict[str, Any]) -> str:
    fig = w.get("figure") if isinstance(w.get("figure"), dict) else {}
    svg = v.overview_svg({}, fig.get("svgs") or {})
    return f'<figure class="overview">{svg}{v.LEGEND}<figcaption>{v.t(fig.get("caption"))}</figcaption></figure>' if svg else ""


def _topics(w: Dict[str, Any], full: bool) -> str:
    out, figs = "", w.get("topic_figures") if full and isinstance(w.get("topic_figures"), dict) else {}
    for i, tp in enumerate(_items(w.get("topics"), "title"), start=1):
        fig = figs.get(str(tp.get("id"))) or {}
        figure = f'<figure>{fig["svg"]}<figcaption>{v.t(fig.get("caption"))}</figcaption></figure>' if fig.get("svg") else ""
        paras = "".join(f'<div class="para"><h4>{v.t(p.get("lead"))}</h4><p>{v.t(p.get("text"))}</p></div>' for p in v._dicts(tp.get("paras"))) if full else ""
        out += f'<article class="talk{" drawn" if figure else ""}" id="topic-{i}"><h3>{v.t(tp["title"])}</h3><div>{paras or v.ul(tp.get("lines"))}</div>{figure}</article>'
    return out or v.EMPTY


def _references(w: Dict[str, Any]) -> str:
    rows = "".join(f'<li><div><a href="{html_lib.escape(r["url"])}">{html_lib.escape(str(r.get("title") or r["url"]))}</a>{_badge(VERDICT, r.get("verdict"))}</div>'
                   f'<div>{v.t(r.get("note"))}</div></li>' for r in v._dicts(w.get("references")))
    return f'<details class="fold" open><summary><h2>외부 자료 확인 <span class="count">{len(w["references"])}건</span></h2></summary><ul class="rows">{rows}</ul></details>' if rows else ""


def share_summary(w: Dict[str, Any]) -> str:
    return v.share_summary({"headline": w.get("headline"), "about": " ".join(str(x) for x in v._list(w.get("takeaways"))[:1])})


def render(inp: v.VisualInputs, w: Dict[str, Any], css: str, *, full: bool) -> str:
    m, e = inp.meta, html_lib.escape
    fig = w.get("figure") if isinstance(w.get("figure"), dict) else {}
    s = w.get("strategy") if isinstance(w.get("strategy"), dict) else {}
    sections = [  # (id, data-section, 제목, 내용)
        ("background", "background", "배경", _background(w, full)),
        ("attendees", "attendees", "참석자", _attendees(inp, w)),
        ("topics", "discussion", "논의 내용", _topics(w, full)),
        ("status", "status", "결론", _status(w, full)),
        ("actions", "action-items", "액션 아이템", _actions(w)),
        ("deals", "deals", "사업 현황", _deals(w)),
        ("strategy", "strategy", "전략 판단", _strategy(s)),
        ("figure", "figure", v.t(fig.get("title")) or "한눈에 보기", _figure(w)),
        ("choices", "choices", "결정이 필요한 것", "".join(_choice(c) for c in _items(s.get("choices"), "question")) if full else ""),
        ("stakes", "stakes", "상대의 우선순위와 위험·기회", _stakes(s) if full else ""),
        ("next", "next-meeting", "다음 미팅 전략", _next(s) if full else ""),
        ("numbers", "numbers", "조건과 숫자", _numbers(w, full)),
        ("asks", "asks", "요청과 답변", _asks(w)),
    ]
    sections = [s for s in sections if s[3]]
    body = "".join(f'<section class="block" id="{i}" data-section="{sec}"><h2>{title}</h2>{content}</section>\n' for i, sec, title, content in sections)
    refs = _references(w)
    body += f'<section class="block" id="refs" data-section="references">{refs}</section>\n' if refs else ""
    main = f"""{switch_nav("full" if full else "brief")}<header data-section="header"><h1>{e(m['TITLE'])}</h1><p class="meta">{e(m['DATE'])} {e(m['START'])}–{e(m['END'])} ({e(m['DURATION'])})</p></header>
<section class="block key" id="key" data-section="tldr"><p class="lead">{v.t(w.get('headline'))}</p>{v.ul(w.get('takeaways'), 'take')}</section>
{body}"""
    if full:
        links = [("key", "핵심 요약"), *((i, title) for i, _, title, _ in sections), *([("refs", "외부 자료 확인")] if refs else [])]
        toc = "".join(f'<li><a href="#{i}">{name}</a></li>' for i, name in links)
        main = f'<div class="shell"><nav class="toc" aria-label="목차"><p class="toc-title">목차</p><ol>{toc}</ol></nav>\n<main class="page brief biz">\n{main}</main></div>'
    else:
        main = f'<main class="brief biz">\n{main}</main>'
    return f"""<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{e(m['TITLE'])} · 미팅록</title>
<meta name="transmeet:meeting-id" content="{e(m['MEETING_ID'])}">
<meta name="transmeet:generated-at" content="{e(m['GENERATED_AT'])}">
<meta name="transmeet:model" content="{e(m['MODEL_ID'])}">
<meta name="transmeet:style" content="{'business' if full else 'business-brief'}">
<style>
{css}
</style>
</head>
<body>
{main}
</body>
</html>
"""
