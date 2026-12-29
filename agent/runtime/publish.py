"""Publish a validated page: S3 upload + a record in the pages table.

Synchronous boto3 — the graph calls it through `asyncio.to_thread`. The page record lives in
its own table (`transmeet-pages`, PK meetingId) rather than on the meeting item: meeting items
carry the whole transcript inline and long meetings sit at the 400 KB item limit, where any
UpdateItem — even one adding a few hundred bytes — is rejected. Publishing therefore never
writes to the meeting item; it only *checks* that the meeting exists, in the same transaction
as the page Put. Fails closed: if the DynamoDB write fails the uploaded object is removed again
(best effort) so no orphan page stays reachable.
"""
from __future__ import annotations

import logging
import re
import secrets
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Dict, List, Optional

from boto3.dynamodb.types import TypeDeserializer, TypeSerializer

from .validator import validate_html

logger = logging.getLogger(__name__)

# 간결판·시각판이 서로를 가리키는 링크의 자리표시 주소. 페이지 ID 는 발행할 때 정해지므로 그때 실제 주소로 바꾼다.
BRIEF_URL = "https://transmeet.invalid/brief"
FULL_URL = "https://transmeet.invalid/full"
_STYLE_RE = re.compile(r'<meta name="transmeet:style" content="([a-z-]+)"')

_serializer = TypeSerializer()
_deserializer = TypeDeserializer()


class PublishError(Exception):
    def __init__(self, errors: List[str], *, transient: bool = False):
        super().__init__("; ".join(errors))
        self.errors = errors
        self.transient = transient


@dataclass
class PublishedPage:
    page_id: str
    url: str
    generated_at: str
    title: str
    share_summary: str
    full_url: Optional[str] = None  # 간결판과 함께 발행한 시각판. 앱의 복사·내보내기가 읽는다
    shared: bool = False  # 새 페이지는 비공개로 시작한다. 이 값이 없는 예전 기록은 공개된 페이지다
    style: Optional[str] = None  # 만든 방식(visual·business). 앱이 다시 만들 때 고른 값으로 보여준다

    def to_item(self) -> Dict[str, Any]:
        """The wire shape (`done.page`, frontend `MeetingPage`) — without the table key."""
        return {
            "pageId": self.page_id,
            "url": self.url,
            "generatedAt": self.generated_at,
            "title": self.title,
            "shareSummary": self.share_summary,
            "shared": self.shared,
            **({"fullUrl": self.full_url} if self.full_url else {}),
            **({"style": self.style} if self.style else {}),
        }


def page_style(html: str) -> Optional[str]:
    m = _STYLE_RE.search(html)
    return m[1].removesuffix("-brief") if m else None


# CloudFront 는 `p/` 만 내보낸다. 새 페이지는 `drafts/` 에 두고, 소유자가 공유하면 meetings Lambda 가 `p/` 로 복사한다.
DRAFT_PREFIX = "drafts"
PUBLIC_PREFIX = "p"


def draft_keys(meeting_id: str, page_id: str) -> List[str]:
    """간결판(또는 하나뿐인 페이지)과 시각판."""
    return [f"{DRAFT_PREFIX}/{meeting_id}/{name}.html" for name in (page_id, f"{page_id}-full")]


def page_keys(meeting_id: str, page_id: str) -> List[str]:
    """한 페이지가 차지할 수 있는 객체 전부(공개본 먼저). S3 삭제는 없는 키도 성공한다."""
    drafts = draft_keys(meeting_id, page_id)
    return [k.replace(DRAFT_PREFIX, PUBLIC_PREFIX, 1) for k in drafts] + drafts


def page_record(meeting_id: str, page: PublishedPage) -> Dict[str, Any]:
    """DynamoDB item (plain dict) for the pages table."""
    return {"meetingId": meeting_id, **page.to_item(), "updatedAt": page.generated_at}


def _cancellation_codes(exc: BaseException) -> List[str]:
    reasons = ((getattr(exc, "response", None) or {}).get("CancellationReasons")) or []
    return [str(r.get("Code") or "") for r in reasons]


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


def publish_html(
    meeting_id: str,
    html: str,
    title: str,
    share_summary: str,
    *,
    full_html: Optional[str] = None,
    s3,
    ddb,
    bucket: str,
    base_url: str,
    table: str,
    pages_table: str,
    max_bytes: int,
) -> PublishedPage:
    """Upload `html` privately and record the page. `table` is the meetings table (existence check only),
    `pages_table` holds the record. Replaces and deletes the meeting's previous page.

    With `full_html`, `html` is the brief page and opens first; the full page sits next to it at
    `<pageId>-full.html` and the two link to each other (BRIEF_URL/FULL_URL become real addresses)."""
    errors: List[str] = []
    title = (title or "").strip()
    if not isinstance(html, str) or not html.strip():
        errors.append("html is required and must be a non-empty string")
    if not title:
        errors.append("title is required")
    if errors:
        raise PublishError(errors)
    errors = [e for h in (html, full_html) if h is not None for e in validate_html(h, max_bytes)]
    if errors:
        raise PublishError(errors)

    previous = ddb_item_to_dict((ddb.get_item(TableName=pages_table, Key={"meetingId": {"S": meeting_id}})).get("Item") or {})
    previous_page_id = previous.get("pageId") if isinstance(previous.get("pageId"), str) else None

    page_id = secrets.token_urlsafe(16)
    keys = draft_keys(meeting_id, page_id)
    # 공유하면 열릴 주소. 그 전에는 이 주소에 아무것도 없다.
    url, full_url = (f"{base_url.rstrip('/')}/{k.removeprefix(DRAFT_PREFIX + '/')}" for k in keys)

    def remove(targets: List[str], what: str) -> None:
        for key in targets:
            try:
                s3.delete_object(Bucket=bucket, Key=key)
            except Exception:
                logger.warning("[publish] failed to delete %s %s", what, key, exc_info=True)

    try:
        for key, body in zip(keys, (html, full_html)):
            if body is not None:
                s3.put_object(
                    Bucket=bucket,
                    Key=key,
                    Body=body.replace(BRIEF_URL, url).replace(FULL_URL, full_url).encode("utf-8"),
                    ContentType="text/html; charset=utf-8",
                    CacheControl="no-cache",
                )
    except Exception:
        remove(keys, "partial upload")
        raise
    page = PublishedPage(
        page_id=page_id,
        url=url,
        generated_at=datetime.now(timezone.utc).isoformat(),
        title=title,
        share_summary=(share_summary or "").strip(),
        full_url=full_url if full_html is not None else None,
        style=page_style(html),
    )
    try:
        # 미팅 항목은 읽기(존재 확인)만 한다 — 400 KB 에 닿은 항목도 ConditionCheck 는 통과한다.
        ddb.transact_write_items(TransactItems=[
            {"ConditionCheck": {
                "TableName": table,
                "Key": {"meetingId": {"S": meeting_id}},
                "ConditionExpression": "attribute_exists(meetingId)",
            }},
            {"Put": {
                "TableName": pages_table,
                "Item": {k: _serializer.serialize(v) for k, v in page_record(meeting_id, page).items()},
            }},
        ])
    except Exception as e:
        remove(keys, "rolled back upload")
        code = (getattr(e, "response", None) or {}).get("Error", {}).get("Code")
        if code == "TransactionCanceledException" and _cancellation_codes(e)[:1] == ["ConditionalCheckFailed"]:
            raise PublishError(["meeting not found"]) from e
        raise
    if previous_page_id and previous_page_id != page_id:
        remove(page_keys(meeting_id, previous_page_id), "previous page")
    return page
