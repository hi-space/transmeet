"""Meeting page generation via the LangGraph agent on Amazon Bedrock AgentCore Runtime.

Flow: build payload from DynamoDB → InvokeAgentRuntime (SSE stream) → relay the agent's
`status/delta/done/error` events to the WebSocket as `page_stream` → remember the terminal
event for `page_status`. The agent publishes the page itself (S3 + DynamoDB); this module
only retries transient failures (new session, then the fallback model) and handles unpublish.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, List, Optional
from uuid import uuid4

from boto3.dynamodb.types import TypeDeserializer

from . import aws_clients
from .config import config
from .message_store import is_note, load_messages
from .notion_schedule import resolve_schedule
from .summary_prompt import transcript_lines

logger = logging.getLogger(__name__)

# 프런트 mergeLoadedMessages 와 동일: 10초 이내 같은 화자 연속 발언은 한 턴으로 본다.
MERGE_WINDOW_SECONDS = 10

# 에이전트 쪽 agent/runtime/model.py ALLOWED_MODEL_IDS 와 같아야 한다 (페이지 meta 에 기록되고 Runtime 이 검증한다)
PAGE_AGENT_MODEL_ID = "global.anthropic.claude-opus-5-5"
PAGE_AGENT_FALLBACK_MODEL_ID = "global.anthropic.claude-opus-5"

# 페이지 스타일 — agent/runtime/graph.py 의 STYLES 키와 같다 (visual: 기술 미팅, business: 비즈니스 미팅)
PAGE_STYLES = ("visual", "business")
RETIRED_PAGE_STYLES = ("detailed",)  # 새로고침하지 않은 탭이 아직 보낼 수 있다 — 기본 스타일로 만든다
DEFAULT_PAGE_STYLE = "visual"


def _parse_ts(ts: str) -> Optional[datetime]:
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except (TypeError, ValueError, AttributeError):
        return None


def _normalize(raw: Dict[str, Any], fallback_ts: str) -> Dict[str, Any]:
    """Accept either DynamoDB-shaped (originalText) or frontend-shaped (original) messages."""
    return {
        "timestamp": raw.get("timestamp") or fallback_ts,
        "speaker": raw.get("speaker") or "speaker1",
        "original": (raw.get("originalText") or raw.get("original") or "").strip(),
        "translation": (raw.get("translatedText") or raw.get("translation") or "").strip(),
        "detectedLanguage": raw.get("detectedLanguage") or "",
    }


def merge_messages(messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    normalized: List[Dict[str, Any]] = []
    last_ts = ""
    for raw in messages:
        if is_note(raw):
            continue
        m = _normalize(raw, last_ts)
        if not m["original"]:
            continue
        normalized.append(m)
        last_ts = m["timestamp"]
    normalized.sort(key=lambda m: _parse_ts(m["timestamp"]) or datetime.min.replace(tzinfo=timezone.utc))

    merged: List[Dict[str, Any]] = []
    for m in normalized:
        if merged:
            prev = merged[-1]
            a, b = _parse_ts(prev["timestamp"]), _parse_ts(m["timestamp"])
            close = a is not None and b is not None and 0 <= (b - a).total_seconds() < MERGE_WINDOW_SECONDS
            if prev["speaker"] == m["speaker"] and close:
                prev["original"] = " ".join(x for x in (prev["original"], m["original"]) if x)
                prev["translation"] = " ".join(x for x in (prev["translation"], m["translation"]) if x)
                prev["timestamp"] = m["timestamp"]
                continue
        merged.append(dict(m))
    return merged


def build_meeting_payload(
    item: Dict[str, Any],
    *,
    inline_messages: Optional[List[Dict[str, Any]]] = None,
    now: Optional[datetime] = None,
    model_id: str,
    style: str = DEFAULT_PAGE_STYLE,
    schedule: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    source = inline_messages if inline_messages else (item.get("messages") or [])
    messages = merge_messages(source)
    started = item.get("createdAt") or (messages[0]["timestamp"] if messages else "")
    ended = messages[-1]["timestamp"] if messages else started
    speakers: List[str] = []
    languages: List[str] = []
    for m in messages:
        speaker = m["speaker"]
        match = re.fullmatch(r"speaker([1-9][0-9]*)", speaker)
        label = f"Speaker {match[1]}" if match else ("Me" if speaker == "me" else speaker)
        if label not in speakers:
            speakers.append(label)
        if m["detectedLanguage"] and m["detectedLanguage"] not in languages:
            languages.append(m["detectedLanguage"])
    generated = (now or datetime.now(timezone.utc)).isoformat()
    return {
        "meeting": {
            "meetingId": item.get("meetingId", ""),
            "title": (schedule or {}).get("meetingTitle") or item.get("title", ""),
            "startedAt": started,
            "endedAt": ended,
            "speakers": speakers,
            "languages": languages,
            "generatedAt": generated,
            "modelId": model_id,
            "style": style,
            # 회의 정보(Notion 일정). 참석 예정자이지 실제 참석자가 아니다.
            **({"schedule": {k: schedule.get(k) for k in ("title", "invitees", "purpose")}} if schedule else {}),
        },
        "messages": messages,
    }


# ─── DynamoDB helpers ────────────────────────────────────────────────────────

_deserializer = TypeDeserializer()


def _plain(value: Any) -> Any:
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, list):
        return [_plain(v) for v in value]
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    return value


def ddb_item_to_dict(item: Dict[str, Any]) -> Dict[str, Any]:
    return {k: _plain(_deserializer.deserialize(v)) for k, v in (item or {}).items()}


def is_shared(page: Dict[str, Any]) -> bool:
    """링크로 열리는 페이지인지. `shared` 가 없는 기록은 비공개가 생기기 전에 공개된 페이지다."""
    return page.get("shared") is not False


def page_key(meeting_id: str, page_id: str, *, shared: bool = True) -> str:
    """CloudFront 는 `p/` 만 내보낸다. 비공개 페이지와 공유한 페이지의 원본은 `drafts/` 에 있다."""
    return f"{'p' if shared else 'drafts'}/{meeting_id}/{page_id}.html"


async def unpublish_page(meeting_id: str, *, s3, ddb, bucket: str, pages_table: str, page_id: str) -> None:
    # S3 삭제가 실패하면 DynamoDB 는 건드리지 않는다 — 링크가 살아 있는데 "해제됨"으로 보이면 안 된다.
    # 간결판과 함께 발행한 시각판은 `<pageId>-full.html` 에 있다. 없던 페이지여도 S3 삭제는 성공한다.
    for shared in (True, False):
        for name in (f"{page_id}-full", page_id):
            await s3.delete_object(Bucket=bucket, Key=page_key(meeting_id, name, shared=shared))
    await ddb.delete_item(TableName=pages_table, Key={"meetingId": {"S": meeting_id}})


async def load_page(ddb, pages_table: str, meeting_id: str) -> Optional[Dict[str, Any]]:
    """The meeting's page record from the pages table, or None."""
    res = await ddb.get_item(
        TableName=pages_table, Key={"meetingId": {"S": meeting_id}}, ConsistentRead=True,
    )
    item = ddb_item_to_dict(res.get("Item") or {})
    return item if item.get("pageId") else None


# ─── Request validation ──────────────────────────────────────────────────────

MEETING_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
MAX_INLINE_MESSAGES = 2000
MAX_INLINE_CHARS = 400_000


class PageRequestError(Exception):
    """클라이언트 요청이 잘못됐을 때 — 메시지를 그대로 page_stream error 로 보낸다."""


def check_page_style(style: Any) -> str:
    """페이지 스타일(agent/runtime/graph.py STYLES 와 같은 값). 없으면 기본(시각 회의록)."""
    if style is None or style == "" or style in RETIRED_PAGE_STYLES:
        return DEFAULT_PAGE_STYLE
    if style not in PAGE_STYLES:
        raise PageRequestError("알 수 없는 페이지 스타일입니다")
    return style


def check_meeting_id(meeting_id: Any) -> None:
    if not isinstance(meeting_id, str) or not MEETING_ID_RE.fullmatch(meeting_id):
        raise PageRequestError("잘못된 미팅 ID입니다")


def check_inline_messages(messages: Any) -> None:
    if messages is None:
        return
    if not isinstance(messages, list) or not all(isinstance(m, dict) for m in messages):
        raise PageRequestError("메시지 형식이 올바르지 않습니다")
    if len(messages) > MAX_INLINE_MESSAGES:
        raise PageRequestError(f"메시지가 너무 많습니다 (최대 {MAX_INLINE_MESSAGES}개)")
    total = sum(len(v) for m in messages for v in m.values() if isinstance(v, str))
    if total > MAX_INLINE_CHARS:
        raise PageRequestError(f"트랜스크립트가 너무 깁니다 (최대 {MAX_INLINE_CHARS:,}자)")


# ─── Dependencies ────────────────────────────────────────────────────────────

@dataclass
class PageAgentDeps:
    agentcore_client: Callable[[], Any]
    s3_client: Callable[[], Any]
    ddb_client: Callable[[], Any]
    runtime_arn: str
    bucket: str
    table: str
    pages_table: str = "transmeet-pages"
    messages_table: str = "transmeet-messages"
    model_id: str = PAGE_AGENT_MODEL_ID
    # 기본 모델의 재시도가 모두 일시 오류로 끝나면 넘어가는 대체 모델. 빈 문자열이면 없음.
    fallback_model_id: str = PAGE_AGENT_FALLBACK_MODEL_ID
    invoke_retries: int = 2
    # 재시도 전 대기(초). 횟수가 남았는데 항목이 모자라면 마지막 값을 반복한다.
    retry_backoff: tuple = (5.0, 15.0)
    # 회의에 연결된 일정(요약과 같은 조회). 연결이 없거나 실패하면 None — 페이지는 그대로 만든다.
    schedule_resolver: Callable[..., Awaitable[Optional[Dict[str, Any]]]] = resolve_schedule

    @classmethod
    def from_config(cls) -> "PageAgentDeps":
        return cls(
            agentcore_client=aws_clients.agentcore_client,
            s3_client=aws_clients.s3_client,
            ddb_client=aws_clients.dynamodb_client,
            runtime_arn=config.PAGE_AGENT_RUNTIME_ARN,
            bucket=config.PAGES_BUCKET,
            table=config.MEETINGS_TABLE,
            pages_table=config.PAGES_TABLE,
            messages_table=config.MESSAGES_TABLE,
            model_id=config.PAGE_AGENT_MODEL_ID,
            fallback_model_id=config.PAGE_AGENT_FALLBACK_MODEL_ID,
            invoke_retries=config.PAGE_AGENT_INVOKE_RETRIES,
        )


# Bedrock 이 일시적으로 거절했거나 연결이 끊긴 경우. 에이전트의 error 이벤트(transient 플래그)와
# InvokeAgentRuntime 자체의 예외 모두 여기로 분류한다.
_TRANSIENT_ERROR_MARKERS = (
    "serviceunavailableexception",
    "throttlingexception",
    "modelnotreadyexception",
    "internalserverexception",
    "modelstreamerrorexception",
    "bedrock is unable to process",
    "read timed out",
    "readtimeouterror",
    "connection reset",
    "connection aborted",
    "runtimeclienterror",
    "serviceexception",
)


def is_transient_agent_error(obj: Any) -> bool:
    if isinstance(obj, dict):
        if obj.get("transient") is True:
            return True
        text = str(obj.get("error", "")).lower()
    else:
        text = str(obj).lower()
        code = ((getattr(obj, "response", None) or {}).get("Error") or {}).get("Code", "")
        text += " " + str(code).lower()
    return any(m in text for m in _TRANSIENT_ERROR_MARKERS)


# 마지막 종료 이벤트(done/error)를 미팅별로 잠시 기억한다 — 소켓이 바뀐 클라이언트가 page_status 로 되묻는다.
PAGE_RESULT_TTL_S = 30 * 60
_LAST_PAGE_RESULTS: Dict[str, tuple] = {}  # meeting_id -> (monotonic_ts, payload)


def _remember_result(meeting_id: str, payload: Dict[str, Any]) -> None:
    now = time.monotonic()
    for mid, (ts, _) in list(_LAST_PAGE_RESULTS.items()):
        if now - ts > PAGE_RESULT_TTL_S:
            del _LAST_PAGE_RESULTS[mid]
    _LAST_PAGE_RESULTS[meeting_id] = (now, payload)


def page_status_event(meeting_id: str, *, discover: bool = False) -> Optional[Dict[str, Any]]:
    """클라이언트가 '아직 생성 중인가?' 라고 물을 때의 응답.

    돌고 있으면 시작 신호도 보내 놓친 자동 생성을 발견하게 한다. 끝났으면 done/error 를 재전송한다.
    discover 는 생성 여부를 모르는 조회라 기록이 없어도 오류를 만들지 않는다.
    """
    running = _ACTIVE_PAGE_TASKS.get(meeting_id)
    if running is not None and not running.done():
        return {"type": "page_stream", "meetingId": meeting_id, "phase": "status", "started": True}
    remembered = _LAST_PAGE_RESULTS.get(meeting_id)
    if remembered and time.monotonic() - remembered[0] <= PAGE_RESULT_TTL_S:
        return dict(remembered[1])
    if discover:
        return None
    return {"type": "page_stream", "meetingId": meeting_id, "phase": "error",
            "error": "생성이 중단되었습니다. 다시 시도하세요"}


async def current_page_status(
    meeting_id: str, *, discover: bool = False, deps: Optional[PageAgentDeps] = None,
) -> Optional[Dict[str, Any]]:
    """page_status_event 와 같되, 끝난 페이지는 지금 기록으로 돌려준다.

    기억해 둔 done 은 만든 직후(비공개)의 모습이다. 그대로 보내면 그 뒤 공유한 회의록이 "나만 볼 수 있음"으로 보인다.
    """
    event = page_status_event(meeting_id, discover=discover)
    if not event or event["phase"] != "done":
        return event
    deps = deps or PageAgentDeps.from_config()
    try:
        async with deps.ddb_client() as ddb:
            page = await load_page(ddb, deps.pages_table, meeting_id)
    except Exception:
        # 확인하지 못한 공유 상태는 보내지 않는다. 클라이언트가 다시 묻는다.
        logger.warning("[page] could not reload page for status meeting=%s", meeting_id, exc_info=True)
        return None
    if not page:
        _LAST_PAGE_RESULTS.pop(meeting_id, None)
        return page_status_event(meeting_id, discover=discover)
    return {**event, "page": {k: v for k, v in page.items() if k not in ("meetingId", "updatedAt")}}


Sender = Callable[[Dict[str, Any]], Awaitable[None]]


def _emitter(send: Sender, meeting_id: str, **tags: Any):
    async def emit(phase: str, **fields: Any) -> None:
        payload = {"type": "page_stream", "meetingId": meeting_id, "phase": phase, **tags, **fields}
        if phase in ("done", "error") and not tags:
            _remember_result(meeting_id, payload)
        try:
            await send(payload)
        except Exception:
            # 소켓이 끊겨도 생성은 끝까지 진행한다 — 결과는 DynamoDB 에 남는다.
            logger.debug("[page] send failed (phase=%s)", phase, exc_info=True)
    return emit


async def _load_meeting(deps: PageAgentDeps, meeting_id: str) -> Dict[str, Any]:
    async with deps.ddb_client() as ddb:
        res = await ddb.get_item(
            TableName=deps.table, Key={"meetingId": {"S": meeting_id}}, ConsistentRead=True,
        )
        raw = res.get("Item")
        item = ddb_item_to_dict(raw or {})
        if raw:
            # 대화는 메시지 테이블에서 읽는다. 마이그레이션 중 회의 항목에 남은 옛 messages 는 덮어쓴다.
            # 메모만 있는 회의를 "저장된 발언 있음"으로 보지 않도록 여기서 뺀다.
            stored = await load_messages(ddb, meeting_id, table=deps.messages_table)
            item["messages"] = [m for m in stored if not is_note(m)]
    return item


# ─── Runtime stream ──────────────────────────────────────────────────────────

def new_session_id() -> str:
    # Runtime 세션 ID 는 33자 이상이어야 한다
    return uuid4().hex + uuid4().hex[:8]


class AgentError(Exception):
    """The agent reported `phase: error`."""

    def __init__(self, message: str, *, transient: bool):
        super().__init__(message)
        self.message = message
        self.transient = transient


class AgentStreamEnded(Exception):
    """The SSE stream closed without a terminal done/error event."""


async def parse_sse_lines(body: Any) -> AsyncIterator[Dict[str, Any]]:
    """Yield JSON objects from `data: ...` lines; skip blanks, comments and malformed lines."""
    async for raw in body.iter_lines():
        line = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
        line = line.strip()
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if not data:
            continue
        try:
            evt = json.loads(data)
        except json.JSONDecodeError:
            logger.warning("[page] malformed SSE line: %.200s", data)
            continue
        if isinstance(evt, dict):
            yield evt


GENERIC_ERROR = "페이지 생성 중 오류가 발생했습니다"


async def _stream_once(ac: Any, deps: PageAgentDeps, payload: Dict[str, Any], emit, meeting_id: str) -> Dict[str, Any]:
    resp = await ac.invoke_agent_runtime(
        agentRuntimeArn=deps.runtime_arn,
        runtimeSessionId=new_session_id(),
        contentType="application/json",
        accept="text/event-stream",
        payload=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
    )
    async for evt in parse_sse_lines(resp["response"]):
        phase = evt.get("phase")
        if phase == "status":
            if evt.get("text"):
                await emit("status", text=evt["text"])
        elif phase == "delta":
            if evt.get("text"):
                await emit("delta", text=evt["text"])
        elif phase == "done":
            page = evt.get("page") or {}
            if evt.get("usage"):
                logger.info("[page] meeting=%s usage=%s", meeting_id, evt["usage"])
            if not page.get("url"):
                raise AgentError(GENERIC_ERROR, transient=False)
            return page
        elif phase == "error":
            raise AgentError(evt.get("error") or GENERIC_ERROR, transient=is_transient_agent_error(evt))
    raise AgentStreamEnded()


async def _published_since(deps: PageAgentDeps, meeting_id: str, since_iso: str) -> Optional[Dict[str, Any]]:
    """The agent may have published before the stream broke — don't generate twice."""
    try:
        async with deps.ddb_client() as ddb:
            page = await load_page(ddb, deps.pages_table, meeting_id)
    except Exception:
        logger.warning("[page] could not re-check page for %s", meeting_id, exc_info=True)
        return None
    if page and page.get("url") and str(page.get("generatedAt", "")) >= since_iso:
        return {k: v for k, v in page.items() if k not in ("meetingId", "updatedAt")}
    return None


async def run_page_generation(
    send: Sender,
    meeting_id: str,
    *,
    inline_messages: Optional[List[Dict[str, Any]]] = None,
    deps: Optional[PageAgentDeps] = None,
    reuse_existing: bool = False,
    prefer_stored_messages: bool = False,
    style: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    deps = deps or PageAgentDeps.from_config()
    emit = _emitter(send, meeting_id)
    # 시계 오차 여유를 두고 '이번 생성 이후 발행됐는가' 를 판단한다
    since_iso = (datetime.now(timezone.utc) - timedelta(seconds=60)).isoformat()

    try:
        await emit("status", text="미팅 기록을 불러오는 중", started=True)
        item = await _load_meeting(deps, meeting_id)
        if not item:
            await emit("error", error="미팅을 찾을 수 없습니다")
            return None
        if reuse_existing:
            async with deps.ddb_client() as ddb:
                existing = await load_page(ddb, deps.pages_table, meeting_id)
            if existing and existing.get("url"):
                page = {k: v for k, v in existing.items() if k not in ("meetingId", "updatedAt")}
                await emit("done", page=page)
                return page
        # 종료 시에는 _stop_recording이 확정·저장한 마지막 발언까지 포함한다.
        # 화면 말풍선은 여러 발언을 합칠 수 있어 두 기록을 단순 연결하면 중복된다.
        if prefer_stored_messages and item.get("messages"):
            inline_messages = None
        if style is None:  # 요청에 없으면 회의에 저장해 둔 선택
            saved = item.get("pageStyle")
            style = saved if saved in PAGE_STYLES else DEFAULT_PAGE_STYLE
        lines = transcript_lines(inline_messages or item.get("messages") or [])
        schedule = None
        if lines:
            await emit("status", text="회의 정보를 확인합니다")
            schedule = await deps.schedule_resolver(meeting_id, item.get("userId") or "", "\n".join(lines), [], None)
        payload = build_meeting_payload(item, inline_messages=inline_messages, model_id=deps.model_id, style=style,
                                        schedule=schedule)
        if not payload["messages"]:
            await emit("error", error="기록이 없습니다")
            return None

        await emit("status", text="에이전트를 시작합니다")
        failures = 0
        using_fallback = False
        async with deps.agentcore_client() as ac:
            while True:
                try:
                    page = await _stream_once(ac, deps, payload, emit, meeting_id)
                    await emit("done", page=page)
                    return page
                except Exception as e:
                    if isinstance(e, AgentError):
                        transient = e.transient
                    elif isinstance(e, AgentStreamEnded):
                        transient = True
                    else:
                        transient = is_transient_agent_error(e)
                    if not transient:
                        raise
                    # 스트림이 끊기기 전에 에이전트가 이미 발행했을 수 있다
                    already = await _published_since(deps, meeting_id, since_iso)
                    if already:
                        logger.info("[page] stream broke after publish meeting=%s — reporting done", meeting_id)
                        await emit("done", page=already)
                        return already
                    failures += 1
                    if failures > deps.invoke_retries:
                        if using_fallback or not deps.fallback_model_id or deps.fallback_model_id == payload["meeting"]["modelId"]:
                            raise
                        logger.warning("[page] primary model exhausted meeting=%s, switching to %s: %s",
                                       meeting_id, deps.fallback_model_id, e)
                        using_fallback = True
                        failures = 0
                        payload["meeting"]["modelId"] = deps.fallback_model_id
                        await emit("status", text="기본 모델이 응답하지 않아 대체 모델로 생성합니다")
                        continue
                    backoff = deps.retry_backoff
                    delay = backoff[min(failures - 1, len(backoff) - 1)] if backoff else 0
                    logger.warning("[page] transient failure meeting=%s attempt=%d/%d: %s",
                                   meeting_id, failures, deps.invoke_retries, e)
                    await emit("status", text=f"모델이 일시적으로 응답하지 않아 다시 시도합니다 ({failures}/{deps.invoke_retries})")
                    if delay:
                        await asyncio.sleep(delay)
    except AgentError as e:
        logger.warning("[page] agent error meeting=%s: %s", meeting_id, e.message)
        await emit("error", error=e.message)
        return None
    except Exception:
        logger.exception("[page] generation failed meeting=%s", meeting_id)
        await emit("error", error=GENERIC_ERROR)
        return None


# 같은 미팅의 생성은 연결과 무관하게 프로세스 안에서 하나만 돈다.
_ACTIVE_PAGE_TASKS: Dict[str, "asyncio.Task[Optional[Dict[str, Any]]]"] = {}


def start_page_generation(
    send: Sender,
    meeting_id: Any,
    *,
    inline_messages: Any = None,
    reuse_existing: bool = False,
    prefer_stored_messages: bool = False,
    style: Any = None,
) -> "asyncio.Task[Optional[Dict[str, Any]]]":
    """자동 생성은 진행 중·발행된 페이지를 재사용하고, 수동 생성의 중복 요청은 거절한다."""
    check_meeting_id(meeting_id)
    check_inline_messages(inline_messages)
    style = None if style is None else check_page_style(style)
    running = _ACTIVE_PAGE_TASKS.get(meeting_id)
    if running is not None and not running.done():
        if reuse_existing:
            return running
        raise PageRequestError("이미 생성 중입니다")
    task = asyncio.create_task(run_page_generation(
        send, meeting_id, inline_messages=inline_messages, reuse_existing=reuse_existing,
        prefer_stored_messages=prefer_stored_messages, style=style,
    ))
    _ACTIVE_PAGE_TASKS[meeting_id] = task

    def _release(t: "asyncio.Task[Optional[Dict[str, Any]]]") -> None:
        if _ACTIVE_PAGE_TASKS.get(meeting_id) is t:
            del _ACTIVE_PAGE_TASKS[meeting_id]

    task.add_done_callback(_release)
    return task


async def run_unpublish(send: Sender, meeting_id: str, *, deps: Optional[PageAgentDeps] = None) -> None:
    deps = deps or PageAgentDeps.from_config()
    emit = _emitter(send, meeting_id, op="unpublish")
    try:
        async with deps.ddb_client() as ddb:
            page = await load_page(ddb, deps.pages_table, meeting_id)
        if not page:
            _LAST_PAGE_RESULTS.pop(meeting_id, None)
            await emit("unpublished")
            return
        async with deps.s3_client() as s3, deps.ddb_client() as ddb:
            await unpublish_page(meeting_id, s3=s3, ddb=ddb, bucket=deps.bucket, pages_table=deps.pages_table, page_id=page["pageId"])
        _LAST_PAGE_RESULTS.pop(meeting_id, None)
        await emit("unpublished")
    except Exception:
        logger.exception("[page] unpublish failed meeting=%s", meeting_id)
        await emit("error", error="회의록을 삭제하지 못했습니다")
