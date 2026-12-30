"""회의 제목 자동 생성. REST Lambda(infra/lambda/shared/titlePrompt.ts)와 같은 JSON 정의·규칙을 쓴다."""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict, List

_DEFINITIONS = json.loads(Path(__file__).with_name("title_prompt.json").read_text(encoding="utf-8"))

# 기본 날짜·시간 형식
_TIMESTAMP = re.compile(r"\d{4}\. \d{1,2}\. \d{1,2}\. (?:오전|오후) \d{1,2}:\d{2}:\d{2}")
_LABEL = re.compile(r"\s*(\[[^\[\]]+\])\s*")


def needs_title(title: str) -> bool:
    """날짜형 기본 제목이거나 `[고객]` 만 적힌 제목. 그 밖에는 사용자가 정한 제목이라 두고 본다."""
    return title.startswith("Meeting ") or bool(_TIMESTAMP.fullmatch(title) or _LABEL.fullmatch(title))


def _label(title: str) -> str:
    match = _LABEL.match(title)
    return match.group(1) if match else ""


def with_group(title: str, group: str) -> str:
    """AI가 지을 제목 앞에 그룹이 붙도록 말머리를 더한다. 그룹은 제목이 아니라 회의의 group 에 있다."""
    return title if not group or _label(title) == f"[{group}]" else f"[{group}] {title}"


def _sample(text: str) -> str:
    """첫머리는 인사와 마이크 점검이 대부분이라, 긴 회의는 처음부터 끝까지 고르게 뽑는다."""
    windows, size = _DEFINITIONS["sampleWindows"], _DEFINITIONS["sampleChars"]
    if len(text) <= windows * size:
        return text
    starts = [i * (len(text) - size) // (windows - 1) for i in range(windows)]
    return "\n…\n".join(text[at:at + size] for at in starts)


def title_request(current_title: str, lines: List[str]) -> Dict[str, Any]:
    """Converse 요청 본문(modelId 제외)."""
    label = _label(current_title)
    head = f"<label>{label}</label>\n\n" if label else ""
    tool = _DEFINITIONS["tool"]
    return {
        "system": [{"text": "\n".join(_DEFINITIONS["systemPrompt"])}],
        "messages": [{"role": "user", "content": [
            {"text": head + "<transcript>\n" + _sample("\n".join(lines)) + "\n</transcript>"},
        ]}],
        "toolConfig": {"tools": [{"toolSpec": tool}], "toolChoice": {"tool": {"name": tool["name"]}}},
        "inferenceConfig": {"maxTokens": _DEFINITIONS["maxTokens"]},
        # 생각이 켜져 있으면 토큰을 생각에 다 써서 제목이 비는 경우가 있다.
        "additionalModelRequestFields": {"thinking": {"type": "disabled"}},
    }


def title_from_response(current_title: str, response: Dict[str, Any]) -> str:
    """새 제목. 모델이 안건을 알 수 없다고 했거나 제목답지 않으면 빈 문자열 — 기존 제목을 둔다."""
    blocks = response.get("output", {}).get("message", {}).get("content", [])
    args = next((b["toolUse"].get("input") for b in blocks if b.get("toolUse")), None)
    topic = args.get("topic") if isinstance(args, dict) else None
    if not isinstance(topic, str):
        return ""
    topic = " ".join(topic.split()).strip("\"'“”*").strip()
    if not topic or len(topic) > _DEFINITIONS["maxTopicChars"]:
        return ""
    return " ".join(filter(None, [_label(current_title), topic]))
