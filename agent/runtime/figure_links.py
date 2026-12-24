"""개요 그림의 번호 항목을 그 내용을 자세히 다룬 주제 카드로 잇는 투명 링크를 얹는다.

모델이 그린 SVG 는 그대로 두고 `</svg>` 앞에 `<a class="hit">` 만 덧붙인다. 번호 옆의 상자·이름·표의 행을
좌표로 찾아 누를 수 있는 영역을 정하고, 찾지 못하거나 SVG 를 해석하지 못하면 링크 없이 원본을 돌려준다.
"""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from math import hypot
from typing import Dict, List, Optional, Tuple

CIRCLED = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫"
Box = Tuple[float, float, float, float]  # x, y, w, h

BADGE_MAX_R = 20          # 이보다 큰 원은 번호 배지로 보지 않는다
BADGE_REACH = 16          # 배지가 상자 모서리 밖에 걸쳐 있어도 그 상자의 번호로 본다
ITEM_MAX_AREA = 0.12      # 그림의 12% 를 넘는 상자는 항목이 아니라 영역(배경)
LABEL_GAP = 40            # 배지와 이름 사이 최대 간격
ROW_MIN_CELLS = 3         # 이름 말고도 같은 줄 글자가 이만큼 있으면 표의 행
PAD = 6


@dataclass
class _Text:
    x: float  # 왼쪽 끝
    y: float  # 기준선
    w: float
    size: float
    text: str


def _num(value: Optional[str], default: float = 0.0) -> float:
    m = re.match(r"\s*(-?\d*\.?\d+)", value or "")
    return float(m.group(1)) if m else default


def _width(text: str, size: float) -> float:
    return sum(size * (1.0 if ord(c) > 0x2E80 else 0.55) for c in text)


def _collect(root: ET.Element) -> Tuple[List[Box], List[Tuple[float, float, float]], List[_Text]]:
    rects: List[Box] = []
    circles: List[Tuple[float, float, float]] = []
    texts: List[_Text] = []

    def walk(el: ET.Element, dx: float, dy: float, size: float, anchor: str) -> None:
        tag = str(el.tag).rsplit("}", 1)[-1]
        if tag in ("defs", "clipPath", "marker"):
            return
        transform = el.get("transform")
        if transform:
            m = re.fullmatch(r"\s*translate\(\s*(-?[\d.]+)(?:[\s,]+(-?[\d.]+))?\s*\)\s*", transform)
            if not m:  # 회전·확대는 좌표를 믿을 수 없다
                return
            dx, dy = dx + float(m.group(1)), dy + float(m.group(2) or 0)
        size, anchor = _num(el.get("font-size"), size), el.get("text-anchor", anchor)
        if tag == "rect":
            rects.append((_num(el.get("x")) + dx, _num(el.get("y")) + dy, _num(el.get("width")), _num(el.get("height"))))
        elif tag == "circle":
            circles.append((_num(el.get("cx")) + dx, _num(el.get("cy")) + dy, _num(el.get("r"))))
        elif tag == "text":
            content = re.sub(r"\s+", " ", "".join(el.itertext())).strip()
            first = next((c for c in el if c.get("x") or c.get("y")), el)
            x, y = _num(el.get("x") or first.get("x")) + dx, _num(el.get("y") or first.get("y")) + dy
            w = _width(content, size)
            texts.append(_Text(x - {"middle": w / 2, "end": w}.get(anchor, 0), y, w, size, content))
        for child in el:
            walk(child, dx, dy, size, anchor)

    walk(root, 0, 0, 16, "start")
    return rects, circles, texts


def _badge_number(tx: _Text, circles: List[Tuple[float, float, float]]) -> Optional[int]:
    """`①` 로 시작하는 글자, 또는 작은 원 안에 든 숫자만 번호로 본다."""
    if tx.text[:1] in CIRCLED and tx.text:
        return CIRCLED.index(tx.text[0]) + 1
    if re.fullmatch(r"\d{1,2}", tx.text):
        cx, cy = tx.x + tx.w / 2, tx.y - tx.size * 0.35
        if any(r <= BADGE_MAX_R and abs(cx - x) <= r and abs(cy - y) <= r for x, y, r in circles):
            return int(tx.text)
    return None


def _union(a: Box, b: Box) -> Box:
    x, y = min(a[0], b[0]), min(a[1], b[1])
    return x, y, max(a[0] + a[2], b[0] + b[2]) - x, max(a[1] + a[3], b[1] + b[3]) - y


def _item_box(badge: _Text, rects: List[Box], texts: List[_Text], badges: List[_Text], area: float) -> Box:
    cx, cy = badge.x + min(badge.w, badge.size) / 2, badge.y - badge.size * 0.35
    own = (badge.x - PAD, badge.y - badge.size - PAD / 2, badge.w + 2 * PAD, badge.size * 1.3 + PAD)
    items = [r for r in rects if r[2] * r[3] <= area * ITEM_MAX_AREA and r[2] >= 40 and r[3] >= 20]
    # 번호는 상자의 왼쪽 위에 붙는다. 위아래 상자의 경계에 걸치면 그 모서리가 가까운 쪽이 주인이다.
    near = [r for r in items if r[0] - BADGE_REACH <= cx <= r[0] + r[2] + BADGE_REACH and r[1] - BADGE_REACH <= cy <= r[1] + r[3] + BADGE_REACH]
    if near:
        return _union(own, min(near, key=lambda r: (hypot(cx - r[0], cy - r[1]), r[2] * r[3])))
    beside = [r for r in items if cx < r[0] <= cx + LABEL_GAP and r[1] <= cy <= r[1] + r[3]]  # 상자 왼쪽 바깥의 번호
    if beside:
        return _union(own, min(beside, key=lambda r: r[0]))
    end = badge.x + badge.w
    line = sorted((t for t in texts if t is not badge and t not in badges and t.x >= end - 2 and abs(t.y - badge.y) <= 4),
                  key=lambda t: t.x)
    if not line or line[0].x - end > LABEL_GAP:
        return own
    last = line[-1] if len(line) > ROW_MIN_CELLS else line[0]
    label = (line[0].x, badge.y - badge.size - PAD / 2, last.x + last.w - line[0].x + PAD, badge.size * 1.3 + PAD)
    return _union(own, label)


def link_points(svg: str, targets: Dict[int, Tuple[str, str]], escape) -> str:
    """`targets` 는 번호 → (이동할 id, 그곳의 제목). 그 번호의 항목만 링크로 만든다."""
    try:
        root = ET.fromstring(svg)
    except ET.ParseError:
        return svg
    view = [float(v) for v in re.findall(r"-?[\d.]+", root.get("viewBox", ""))]
    if len(view) != 4:
        return svg
    rects, circles, texts = _collect(root)
    found = [(n, tx) for tx in texts for n in [_badge_number(tx, circles)] if n in targets]
    badges = [tx for _, tx in found]
    hits = [(n, _item_box(tx, rects, texts, badges, view[2] * view[3])) for n, tx in found]
    hits.sort(key=lambda h: -h[1][2] * h[1][3])  # 겹치면 작은 항목이 위로
    links = "".join(
        f'<a class="hit" href="#{targets[n][0]}" aria-label="{escape(targets[n][1])} 설명으로 이동">'
        f'<rect x="{x:.0f}" y="{y:.0f}" width="{w:.0f}" height="{h:.0f}" rx="6" fill="transparent"/></a>'
        for n, (x, y, w, h) in hits)
    if not links:
        return svg
    # role="img" 이면 보조 기술이 안쪽 링크를 읽지 못한다
    head, sep, rest = svg.partition(">")
    return head.replace('role="img"', 'role="group"') + sep + rest[:rest.rindex("</svg>")] + links + "</svg>"
