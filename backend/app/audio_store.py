"""녹음 오디오 보관.

WS 로 들어오는 16 kHz mono s16le PCM 을 연결별로 모아 S3 에 구간(part) 객체로 올리고,
다운로드·미팅 종료 때 구간을 키 순서(= 시각순)로 이어 ffmpeg 로 MP3 하나를 만든다.

구간으로 나누는 이유: 연결이 끊기거나 태스크가 교체돼도 그때까지 올린 구간은 남는다.
키에 시각과 연결 ID 를 넣어 여러 연결·태스크가 같은 미팅에 올려도 겹치지 않는다.
"""
import asyncio
import hashlib
import logging
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple
from urllib.parse import quote

from botocore.exceptions import ClientError

from .aws_clients import s3_client
from .config import config

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16000
MP3_BITRATE = "64k"

# 같은 미팅의 합치기가 겹치면 같은 키에 두 번 쓰고 두 번 변환한다 — 프로세스 안에서만 직렬화한다.
_merge_locks: Dict[str, Tuple[asyncio.Lock, int]] = {}


def _prefix(meeting_id: str) -> str:
    return f"meetings/{meeting_id}/"


def mp3_key(meeting_id: str) -> str:
    return f"{_prefix(meeting_id)}audio.mp3"


def part_key(meeting_id: str, conn_id: str, now: datetime) -> str:
    """시각(마이크로초까지)이 앞에 와서 사전순 = 시간순이다."""
    stamp = now.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    return f"{_prefix(meeting_id)}parts/{stamp}-{conn_id[:8]}.pcm"


async def _create_once(s3, key: str, **fields) -> bool:
    try:
        await s3.put_object(Bucket=config.AUDIO_BUCKET, Key=key, IfNoneMatch="*", **fields)
        return True
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") not in ("412", "PreconditionFailed"):
            raise
        return False


async def upload_native_part(meeting_id: str, chunk_id: str, captured_at: datetime, pcm: bytes) -> bool:
    """Return True only for the writer that added the PCM. A retry may finish either step."""
    if not config.AUDIO_BUCKET:
        raise RuntimeError("녹음 저장소가 설정되지 않았습니다.")
    stamp = captured_at.strftime("%Y%m%dT%H%M%S%fZ")
    prefix = _prefix(meeting_id)
    # Bind a UUID to one timestamp and payload, including across concurrent connections.
    # The separate index stays outside parts/ so MP3 encoding sees only raw PCM.
    index = f"{prefix}native-chunks/{chunk_id}"
    metadata = {"captured": stamp, "sha256": hashlib.sha256(pcm).hexdigest()}
    async with s3_client() as s3:
        if not await _create_once(s3, index, Body=b"", Metadata=metadata):
            existing = await s3.head_object(Bucket=config.AUDIO_BUCKET, Key=index)
            if existing.get("Metadata") != metadata:
                raise ValueError("같은 녹음 조각 ID의 시각 또는 내용이 다릅니다.")
        key = f"{prefix}parts/{stamp}-{chunk_id}.pcm"
        return await _create_once(s3, key, Body=pcm, ContentType="audio/L16")


async def upload_part(
    meeting_id: str, conn_id: str, pcm: bytes, started_at: Optional[datetime] = None
) -> Optional[str]:
    """`started_at` 은 이 구간의 첫 조각을 받은 시각. 올린 시각으로 키를 매기면, 끊긴 연결의 구간이
    ping 타임아웃 뒤 늦게 올라가 재접속 후 구간보다 뒤에 정렬된다."""
    if not pcm or not config.AUDIO_BUCKET:
        return None
    key = part_key(meeting_id, conn_id, started_at or datetime.now(timezone.utc))
    async with s3_client() as s3:
        await s3.put_object(Bucket=config.AUDIO_BUCKET, Key=key, Body=pcm, ContentType="audio/L16")
    return key


async def put_wav(key: str, wav: bytes) -> None:
    if not config.AUDIO_BUCKET:
        raise RuntimeError("녹음 저장소가 설정되지 않았습니다.")
    async with s3_client() as s3:
        await s3.put_object(Bucket=config.AUDIO_BUCKET, Key=key, Body=wav, ContentType="audio/wav")


async def _list_parts(s3, meeting_id: str) -> List[dict]:
    parts: List[dict] = []
    paginator = s3.get_paginator("list_objects_v2")
    async for page in paginator.paginate(Bucket=config.AUDIO_BUCKET, Prefix=f"{_prefix(meeting_id)}parts/"):
        parts.extend(page.get("Contents", []))
    return sorted(parts, key=lambda o: o["Key"])


async def _mp3_head(s3, meeting_id: str) -> Optional[dict]:
    try:
        return await s3.head_object(Bucket=config.AUDIO_BUCKET, Key=mp3_key(meeting_id))
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
            return None
        raise


async def _encode_parts(s3, keys: List[str]) -> bytes:
    """구간을 하나씩 ffmpeg stdin 에 흘려 넣는다 — 1시간 PCM(약 115 MB)을 메모리에 다 올리지 않는다."""
    proc = await asyncio.create_subprocess_exec(
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-f", "s16le", "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", "pipe:0",
        "-b:a", MP3_BITRATE, "-f", "mp3", "pipe:1",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    assert proc.stdin and proc.stdout and proc.stderr
    stdout_task = asyncio.create_task(proc.stdout.read())
    stderr_task = asyncio.create_task(proc.stderr.read())
    try:
        for key in keys:
            obj = await s3.get_object(Bucket=config.AUDIO_BUCKET, Key=key)
            async with obj["Body"] as body:
                proc.stdin.write(await body.read())
            await proc.stdin.drain()
        proc.stdin.close()
        out, err = await stdout_task, await stderr_task
        if await proc.wait() != 0:
            raise RuntimeError(f"ffmpeg failed: {err.decode(errors='replace')[:500]}")
        return out
    finally:
        # 중간에 실패해도(S3 오류, ffmpeg 조기 종료) 좀비 프로세스와 회수 안 된 태스크를 남기지 않는다
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
        for t in (stdout_task, stderr_task):
            if not t.done():
                t.cancel()
            await asyncio.gather(t, return_exceptions=True)


async def ensure_merged(meeting_id: str) -> Optional[str]:
    """최신 MP3 의 키를 돌려준다. 구간이 없으면 None.

    MP3 에 이미 들어 있는 구간과 내용이 모두 같으면 다시 변환하지 않는다.
    """
    if not config.AUDIO_BUCKET:
        return None
    # 미팅마다 락이 쌓이지 않게 쓰는 쪽 수를 센다. Lock.locked() 는 해제 직후 대기자가 있어도 False 라 기준이 못 된다.
    lock, users = _merge_locks.get(meeting_id, (asyncio.Lock(), 0))
    _merge_locks[meeting_id] = (lock, users + 1)
    try:
        async with lock:
            return await _merge_locked(meeting_id)
    finally:
        lock, users = _merge_locks[meeting_id]
        if users <= 1:
            _merge_locks.pop(meeting_id, None)
        else:
            _merge_locks[meeting_id] = (lock, users - 1)


async def _merge_locked(meeting_id: str) -> Optional[str]:
    key = mp3_key(meeting_id)
    async with s3_client() as s3:
        while True:
            head = await _mp3_head(s3, meeting_id)
            parts = await _list_parts(s3, meeting_id)
            if not parts:
                return None
            # S3 timestamps have second resolution, and a part may arrive while encoding.
            digest = hashlib.sha256()
            for part in parts:
                digest.update(f"{part['Key']}\0{part['ETag']}\n".encode())
            fingerprint = digest.hexdigest()
            if head and head.get("Metadata", {}).get("parts-sha256") == fingerprint:
                return key
            data = await _encode_parts(s3, [p["Key"] for p in parts])
            condition = {"IfMatch": head["ETag"]} if head else {"IfNoneMatch": "*"}
            try:
                await s3.put_object(
                    Bucket=config.AUDIO_BUCKET, Key=key, Body=data, ContentType="audio/mpeg",
                    Metadata={"parts-sha256": fingerprint}, **condition,
                )
            except ClientError as exc:
                if exc.response.get("Error", {}).get("Code") in (
                    "409", "ConditionalRequestConflict", "412", "PreconditionFailed",
                ):
                    continue  # Another task published while ffmpeg was running. Check its snapshot.
                raise
            logger.info("[audio] merged meeting_id=%s parts=%d mp3_bytes=%d", meeting_id, len(parts), len(data))
            return key


async def presign(key: str, expires: int, filename: str) -> str:
    # filename* 로 한글 미팅 제목도 그대로 파일 이름이 된다 (RFC 5987)
    disposition = f"attachment; filename=\"meeting.mp3\"; filename*=UTF-8''{quote(filename)}"
    async with s3_client() as s3:
        return await s3.generate_presigned_url(
            "get_object",
            Params={
                "Bucket": config.AUDIO_BUCKET, "Key": key,
                "ResponseContentDisposition": disposition, "ResponseCacheControl": "private, no-store",
            },
            ExpiresIn=expires,
        )
