"""Optional schedule lookup and the automatic Notion save after a summary. The Notion Lambda keeps the user's access token and checks ownership."""
import asyncio
import json
import logging


from .aws_clients import lambda_client
from .config import config

logger = logging.getLogger(__name__)


async def resolve_schedule(meeting_id: str, owner: str, transcript: str, live: list,
                           time_zone: str | None, *, mode: str | None = None) -> dict | None:
    if not config.NOTION_FUNCTION or not owner:
        return None
    try:
        # 끝난 회의는 대화 전체로 비교한다. Notion 읽기 12초 + 큰 모델 25초까지 걸릴 수 있다.
        thorough = mode is None
        async with asyncio.timeout(45 if thorough else 17), lambda_client() as client:
            result = await client.invoke(
                FunctionName=config.NOTION_FUNCTION,
                Payload=json.dumps({"scheduleResolve": {
                    "meetingId": meeting_id, "userId": owner, "live": live,
                    "transcript": transcript, "timeZone": time_zone,
                    **({"mode": mode} if mode else {"thorough": thorough}),
                }}, ensure_ascii=False).encode(),
            )
            async with result["Payload"] as stream:
                data = await stream.read()
            if result.get("FunctionError"):
                return None
            return json.loads(data)
    except Exception as exc:
        logger.warning("Optional Notion schedule unavailable: %s", type(exc).__name__)
        return None


async def auto_export(meeting_id: str, owner: str) -> dict | None:
    """새 요약을 사용자의 기본 방식으로 Notion 에 저장하기 시작한다. 켜고 끄는 설정과 중복 확인은 Notion Lambda 가 한다."""
    if not config.NOTION_FUNCTION or not owner:
        return None
    try:
        async with asyncio.timeout(35), lambda_client() as client:
            result = await client.invoke(
                FunctionName=config.NOTION_FUNCTION,
                Payload=json.dumps({"notionAutoExport": {"meetingId": meeting_id, "userId": owner}}).encode(),
            )
            async with result["Payload"] as stream:
                data = await stream.read()
            if result.get("FunctionError"):
                raise RuntimeError("function error")
            return json.loads(data)
    except Exception as exc:
        logger.warning("Automatic Notion save did not start meeting=%s: %s", meeting_id, type(exc).__name__)
        return {"status": "failed", "message": "요약을 Notion에 자동 저장하지 못했습니다. 저장 버튼으로 다시 시도해 주세요."}
