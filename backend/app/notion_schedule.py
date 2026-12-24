"""Optional schedule lookup. The Notion Lambda keeps the user's access token and checks ownership."""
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
        if len(transcript) > 8000:
            mid = len(transcript) // 2
            transcript = "\n…\n".join((transcript[:2600], transcript[mid - 1300:mid + 1300], transcript[-2600:]))
        async with asyncio.timeout(17), lambda_client() as client:
            result = await client.invoke(
                FunctionName=config.NOTION_FUNCTION,
                Payload=json.dumps({"scheduleResolve": {
                    "meetingId": meeting_id, "userId": owner, "live": live,
                    "transcript": transcript, "timeZone": time_zone,
                    **({"mode": mode} if mode else {}),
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
