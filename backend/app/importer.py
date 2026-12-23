"""파일 가져오기 — 녹음하지 않은 텍스트·오디오 파일을 회의 발화로 등록한다.

흐름: 브라우저가 서명 URL 로 S3 에 올림 → WS `startImport` → 이 모듈이 내용을 발화 단위로 나눠
번역하고 메시지 테이블에 저장하며 `import_message`·`import_status` 이벤트를 보낸다.
저장 형식은 녹음 발화와 같으므로 요약·페이지·Q&A 가 그대로 쓴다. 가져온 발화에는 `importId` 가
붙어 화면이 이웃 발화와 한 말풍선으로 합치지 않는다.

- 텍스트(.txt .md .srt .vtt): 빈 줄로 나뉜 문단(없으면 줄) 단위, 긴 문단은 문장 경계에서 자른다.
- 오디오(mp3 m4a wav …): Transcribe 배치 작업으로 받아쓰고, 쉼·문장 끝 기준으로 묶는다.

ws_handler 에 의존하지 않도록 번역·저장·송신은 호출하는 쪽이 넘긴다.
"""
import asyncio
import json
import logging
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Awaitable, Callable, List, Optional, Tuple

from .aws_clients import (
    S3_SIGV4_CONFIG,
    dynamodb_client,
    generate_message_id,
    resolve_detected_language,
    s3_client,
    transcribe_client,
)
from .config import config
from .language_settings import resolve_translation_target

logger = logging.getLogger(__name__)

TEXT_EXTS = {"txt", "md", "srt", "vtt"}
# 확장자 → Transcribe MediaFormat
AUDIO_FORMATS = {
    "mp3": "mp3", "m4a": "m4a", "mp4": "mp4", "wav": "wav", "flac": "flac",
    "ogg": "ogg", "webm": "webm", "amr": "amr",
}
CONTENT_TYPES = {
    "txt": "text/plain", "md": "text/markdown", "srt": "text/plain", "vtt": "text/vtt",
    "mp3": "audio/mpeg", "m4a": "audio/mp4", "mp4": "video/mp4", "wav": "audio/wav",
    "flac": "audio/flac", "ogg": "audio/ogg", "webm": "audio/webm", "amr": "audio/amr",
}
MAX_TEXT_BYTES = 2 * 1024 * 1024
MAX_AUDIO_BYTES = 1024 * 1024 * 1024  # Transcribe 한도는 2 GB·4시간 — 업로드 시간을 생각해 1 GB
MAX_SEGMENTS = 3000
MAX_SEGMENT_CHARS = 500
UPLOAD_URL_EXPIRES = 900
TRANSLATION_CONCURRENCY = 6
TRANSCRIBE_POLL_SECS = 5.0
TRANSCRIBE_TIMEOUT_SECS = 3 * 3600
# 오디오 조각 묶기: 이 간격 이상 쉬면 새 발화, 문장이 끝났고 이 길이 이상이면 새 발화
AUDIO_GAP_SECS = 2.0
AUDIO_MIN_CHARS = 120

TRANSCRIBE_LANGS = {"ko": "ko-KR", "en": "en-US"}
_SENTENCE_END = re.compile(r"(?<=[.?!。？！])\s+")
_ENDS_SENTENCE = re.compile(r"[.?!。？！]\s*$")
_SUBTITLE_TIMING = re.compile(r"-->")

_IMPORT_ID = re.compile(r"^[0-9a-f]{32}$")


class ImportFailure(Exception):
    """사용자에게 그대로 보여 줄 수 있는 가져오기 실패."""


@dataclass
class ImportJob:
    meeting_id: str
    import_id: str
    file_name: str
    kind: str  # "text" | "audio"
    ext: str
    key: str
    source_lang: str = "auto"
    translation_target: str = "auto"
    model_id: str = ""
    # 끊긴 동안의 녹음이면 그 녹음이 시작된 시각. 발화를 실제 시각에 놓는다.
    started_at: Optional[datetime] = None


@dataclass
class Segment:
    start: float  # 파일 처음부터 초 (오디오 묶기에만 쓴다)
    text: str


def valid_import_id(value: object) -> bool:
    return isinstance(value, str) and bool(_IMPORT_ID.match(value))


def classify(file_name: str) -> Tuple[str, str]:
    """파일 이름으로 (종류, 확장자)를 정한다. 지원하지 않으면 ImportFailure."""
    ext = file_name.rsplit(".", 1)[-1].lower() if "." in file_name else ""
    if ext in TEXT_EXTS:
        return "text", ext
    if ext in AUDIO_FORMATS:
        return "audio", ext
    raise ImportFailure("지원하지 않는 파일 형식입니다. 텍스트(txt·md·srt·vtt)나 오디오(mp3·m4a·wav·flac·ogg·webm) 파일을 올려 주세요.")


def max_bytes(kind: str) -> int:
    return MAX_TEXT_BYTES if kind == "text" else MAX_AUDIO_BYTES


def upload_key(meeting_id: str, import_id: str, ext: str) -> str:
    # meetings/{id}/ 아래라 회의를 지우면 함께 지워진다. parts/ 가 아니라 MP3 합치기에는 섞이지 않는다.
    return f"meetings/{meeting_id}/imports/{import_id}.{ext}"


def transcript_key(meeting_id: str, import_id: str) -> str:
    return f"meetings/{meeting_id}/imports/{import_id}.transcript.json"


# ─── 텍스트 나누기 ──────────────────────────────────────────────────────────────

def decode_text(data: bytes) -> str:
    """UTF-8(BOM 포함)을 먼저, 안 되면 윈도 한글(CP949)로 읽는다."""
    for encoding in ("utf-8-sig", "cp949"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    raise ImportFailure("텍스트 인코딩을 읽지 못했습니다. UTF-8 로 저장해 다시 올려 주세요.")


def _strip_subtitle_markup(text: str) -> str:
    """SRT·VTT 의 번호·시간 줄·헤더를 지우고 자막 문장만 남긴다. 자막 블록 사이 빈 줄은 줄바꿈으로 줄인다."""
    lines = []
    for line in text.splitlines():
        stripped = line.strip()
        if (not stripped or stripped.isdigit() or _SUBTITLE_TIMING.search(stripped)
                or stripped.startswith(("WEBVTT", "NOTE", "STYLE"))):
            continue
        lines.append(re.sub(r"<[^>]+>", "", stripped))
    return "\n".join(lines)


def _chunk_long(text: str, limit: int = MAX_SEGMENT_CHARS) -> List[str]:
    """limit 보다 긴 문단을 문장 경계에서 자른다. 한 문장이 limit 을 넘으면 그대로 끊는다."""
    if len(text) <= limit:
        return [text]
    chunks: List[str] = []
    current = ""
    for sentence in _SENTENCE_END.split(text):
        while len(sentence) > limit:
            if current:
                chunks.append(current)
                current = ""
            chunks.append(sentence[:limit])
            sentence = sentence[limit:].lstrip()
        if not sentence:
            continue
        if current and len(current) + 1 + len(sentence) > limit:
            chunks.append(current)
            current = sentence
        else:
            current = f"{current} {sentence}" if current else sentence
    if current:
        chunks.append(current)
    return chunks


def split_text(text: str, ext: str = "txt") -> List[str]:
    """텍스트 파일을 발화 단위로 나눈다.

    빈 줄로 나뉜 문단이 있으면 문단 단위로 보되, 문단 안에서는 문장 부호로 끝나지 않은 줄만
    다음 줄과 잇는다(줄 바꿈 포장). 문장이 끝난 줄은 따로 둔다 — 문단과 한 줄짜리 대화가
    섞인 파일에서 서로 다른 말이 한 말풍선에 들어가지 않게.
    빈 줄이 없으면 줄 하나가 한 발화다. 대화록은 보통 한 줄에 한 사람의 말이다.
    """
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if ext in ("srt", "vtt"):
        text = _strip_subtitle_markup(text)
    text = text.strip()
    if not text:
        return []
    blocks = re.split(r"\n\s*\n", text)
    if len(blocks) > 1:
        units = []
        for block in blocks:
            current = ""
            for line in (line.strip() for line in block.splitlines()):
                if not line:
                    continue
                current = f"{current} {line}" if current else line
                if _ENDS_SENTENCE.search(line):
                    units.append(current)
                    current = ""
            if current:
                units.append(current)
    else:
        units = [line.strip() for line in text.splitlines()]
    segments: List[str] = []
    for unit in units:
        if unit:
            segments.extend(_chunk_long(unit))
    return segments


# ─── Transcribe 결과 해석 ───────────────────────────────────────────────────────

def _segments_from_items(items: list) -> List[Segment]:
    """audio_segments 가 없는 예전 결과 — 단어(items)를 문장 부호 기준으로 묶는다."""
    segments: List[Segment] = []
    words: List[str] = []
    start: Optional[float] = None
    for item in items:
        content = (item.get("alternatives") or [{}])[0].get("content", "")
        if item.get("type") == "punctuation":
            if words:
                words[-1] += content
            if content in (".", "?", "!") and words:
                segments.append(Segment(start or 0.0, " ".join(words)))
                words, start = [], None
            continue
        if start is None:
            start = float(item.get("start_time") or 0.0)
        words.append(content)
    if words:
        segments.append(Segment(start or 0.0, " ".join(words)))
    return segments


def parse_transcript(doc: dict) -> List[Segment]:
    """Transcribe 배치 결과 JSON → 시작 시각이 붙은 조각 목록 (쉼 단위)."""
    results = doc.get("results") or {}
    raw = results.get("audio_segments")
    if raw:
        segments = [
            Segment(float(s.get("start_time") or 0.0), (s.get("transcript") or "").strip())
            for s in raw
        ]
        return [s for s in segments if s.text]
    return _segments_from_items(results.get("items") or [])


def group_audio_segments(segments: List[Segment]) -> List[Segment]:
    """짧은 쉼 단위 조각을 말풍선 크기로 묶는다.

    길게 쉬면(AUDIO_GAP_SECS) 새 발화, 문장이 끝났고 AUDIO_MIN_CHARS 이상 모였으면 새 발화,
    MAX_SEGMENT_CHARS 를 넘기면 새 발화. 실시간 녹음 말풍선과 비슷한 크기가 된다.
    """
    grouped: List[Segment] = []
    current: Optional[Segment] = None
    previous_start = 0.0
    for segment in segments:
        if current is not None:
            gap = segment.start - previous_start
            joined = f"{current.text} {segment.text}"
            boundary = (
                gap >= AUDIO_GAP_SECS
                or len(joined) > MAX_SEGMENT_CHARS
                or (_ENDS_SENTENCE.search(current.text) and len(current.text) >= AUDIO_MIN_CHARS)
            )
            if boundary:
                grouped.append(current)
                current = Segment(segment.start, segment.text)
            else:
                current = Segment(current.start, joined)
        else:
            current = Segment(segment.start, segment.text)
        previous_start = segment.start
    if current is not None:
        grouped.append(current)
    return grouped


# ─── S3 · Transcribe ───────────────────────────────────────────────────────────

async def presign_upload(key: str, content_type: str, size: int) -> str:
    """PUT 서명 URL. Content-Length 를 서명에 넣어, 검사를 통과한 크기 그대로만 올릴 수 있다."""
    async with s3_client(S3_SIGV4_CONFIG) as s3:
        return await s3.generate_presigned_url(
            "put_object",
            Params={
                "Bucket": config.AUDIO_BUCKET, "Key": key,
                "ContentType": content_type, "ContentLength": size,
            },
            ExpiresIn=UPLOAD_URL_EXPIRES,
        )


async def _object_size(key: str) -> int:
    async with s3_client() as s3:
        try:
            head = await s3.head_object(Bucket=config.AUDIO_BUCKET, Key=key)
        except Exception as exc:
            raise ImportFailure("올린 파일을 찾지 못했습니다. 다시 올려 주세요.") from exc
    return int(head.get("ContentLength") or 0)


async def _read_object(key: str, limit: Optional[int] = None) -> bytes:
    """객체를 읽는다. limit 이 있으면 그보다 1 바이트만 더 읽어, 넘으면 ImportFailure.

    크기 확인(head) 뒤 같은 URL 로 더 큰 파일을 덮어써도 메모리에 다 올리지 않는다.
    """
    params = {"Bucket": config.AUDIO_BUCKET, "Key": key}
    if limit is not None:
        params["Range"] = f"bytes=0-{limit}"
    async with s3_client() as s3:
        obj = await s3.get_object(**params)
        async with obj["Body"] as body:
            data = await body.read()
    if limit is not None and len(data) > limit:
        raise ImportFailure("파일이 너무 큽니다.")
    return data


async def _delete_objects(keys: List[str]) -> None:
    try:
        async with s3_client() as s3:
            for key in keys:
                await s3.delete_object(Bucket=config.AUDIO_BUCKET, Key=key)
    except Exception:
        logger.warning("[import] cleanup failed keys=%s", keys, exc_info=True)


async def transcribe_file(job: ImportJob, *, sleep=asyncio.sleep) -> List[Segment]:
    """Transcribe 배치 작업을 돌려 받아쓴 조각을 돌려준다. 작업 기록은 끝나면 지운다."""
    name = f"transmeet-import-{job.import_id}"
    params = {
        "TranscriptionJobName": name,
        "Media": {"MediaFileUri": f"s3://{config.AUDIO_BUCKET}/{job.key}"},
        "MediaFormat": AUDIO_FORMATS[job.ext],
        "OutputBucketName": config.AUDIO_BUCKET,
        "OutputKey": transcript_key(job.meeting_id, job.import_id),
    }
    if job.source_lang in TRANSCRIBE_LANGS:
        params["LanguageCode"] = TRANSCRIBE_LANGS[job.source_lang]
    else:
        # 한국어·영어가 섞인 회의도 있으므로 다국어 식별을 쓴다
        params["IdentifyMultipleLanguages"] = True
        params["LanguageOptions"] = list(TRANSCRIBE_LANGS.values())
    async with transcribe_client() as tc:
        await tc.start_transcription_job(**params)
        try:
            waited = 0.0
            while True:
                resp = await tc.get_transcription_job(TranscriptionJobName=name)
                status = resp["TranscriptionJob"]["TranscriptionJobStatus"]
                if status == "COMPLETED":
                    break
                if status == "FAILED":
                    reason = resp["TranscriptionJob"].get("FailureReason") or "알 수 없는 오류"
                    logger.warning("[import] transcription failed import_id=%s reason=%s", job.import_id, reason)
                    raise ImportFailure(f"오디오를 받아 적지 못했습니다: {reason}")
                if waited >= TRANSCRIBE_TIMEOUT_SECS:
                    raise ImportFailure("받아쓰기가 너무 오래 걸려 중단했습니다.")
                await sleep(TRANSCRIBE_POLL_SECS)
                waited += TRANSCRIBE_POLL_SECS
        finally:
            try:
                await tc.delete_transcription_job(TranscriptionJobName=name)
            except Exception:
                logger.warning("[import] delete_transcription_job failed name=%s", name, exc_info=True)
    doc = json.loads(await _read_object(transcript_key(job.meeting_id, job.import_id)))
    return group_audio_segments(parse_transcript(doc))


# ─── 실행 ──────────────────────────────────────────────────────────────────────

Send = Callable[[dict], Awaitable[None]]
Translate = Callable[[str, str, str, str], Awaitable[str]]  # (text, source, target, model) → 번역
Persist = Callable[[str, dict], Awaitable[None]]  # (meeting_id, message)


def message_timestamps(count: int, now: datetime, after: Optional[datetime] = None) -> List[str]:
    """가져온 발화의 시각 — 1 ms 간격으로 순서만 지킨다.

    회의의 마지막 발화(after) 뒤, 가능하면 지금 직전에 놓는다. 오디오 파일 안의 실제 간격을 쓰면
    한 시간짜리 파일이 최근 한 시간의 녹음 발화 사이에 끼어 정렬되므로 쓰지 않는다.
    """
    start = now - timedelta(milliseconds=count)
    if after is not None and start <= after:
        start = after + timedelta(milliseconds=1)
    return [(start + timedelta(milliseconds=i)).isoformat() for i in range(count)]


async def latest_message_time(meeting_id: str) -> Optional[datetime]:
    """회의의 가장 늦은 발화 시각 (정렬 키 `{timestamp}#{id}` 내림차순 첫 항목)."""
    async with dynamodb_client() as ddb:
        resp = await ddb.query(
            TableName=config.MESSAGES_TABLE,
            KeyConditionExpression="meetingId = :m",
            ExpressionAttributeValues={":m": {"S": meeting_id}},
            ScanIndexForward=False,
            Limit=1,
            ProjectionExpression="sk",
        )
    items = resp.get("Items") or []
    if not items:
        return None
    try:
        parsed = datetime.fromisoformat(items[0]["sk"]["S"].split("#", 1)[0].replace("Z", "+00:00"))
    except (KeyError, ValueError):
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


async def run_import(
    job: ImportJob,
    *,
    send: Send,
    translate: Translate,
    persist: Persist,
    now: Optional[datetime] = None,
    latest: Callable[[str], Awaitable[Optional[datetime]]] = latest_message_time,
) -> int:
    """가져오기 한 건을 끝까지 처리한다. 저장한 발화 수를 돌려준다. 예외는 밖으로 던지지 않는다."""

    async def status(phase: str, **extra) -> None:
        try:
            await send({
                "type": "import_status", "meetingId": job.meeting_id, "importId": job.import_id,
                "fileName": job.file_name, "kind": job.kind, "phase": phase, **extra,
            })
        except Exception:
            pass  # 연결이 끊겨도 저장은 계속한다

    saved = 0
    try:
        size = await _object_size(job.key)
        if size > max_bytes(job.kind):
            raise ImportFailure("파일이 너무 큽니다.")
        if job.kind == "text":
            await status("reading")
            segments = [Segment(float(i), t) for i, t in enumerate(split_text(decode_text(await _read_object(job.key, MAX_TEXT_BYTES)), job.ext))]
        else:
            await status("transcribing")
            segments = await transcribe_file(job)
        if not segments and job.started_at is not None:
            await status("done", done=0, total=0)  # 끊긴 동안 아무도 말하지 않았다
            return 0
        if not segments:
            raise ImportFailure("파일에서 등록할 내용을 찾지 못했습니다.")
        if len(segments) > MAX_SEGMENTS:
            raise ImportFailure(f"발화가 너무 많습니다({len(segments)}개). {MAX_SEGMENTS}개 이하로 나눠 올려 주세요.")

        total = len(segments)
        await status("translating", done=0, total=total)
        if job.started_at is not None:
            timestamps = [(job.started_at + timedelta(seconds=s.start)).isoformat() for s in segments]
        else:
            timestamps = message_timestamps(total, now or datetime.now(timezone.utc), await latest(job.meeting_id))
        slots = asyncio.Semaphore(TRANSLATION_CONCURRENCY)
        fixed_source = "" if job.source_lang in ("auto", "", None) else job.source_lang

        async def translate_one(text: str) -> Tuple[str, str, str]:
            detected = resolve_detected_language(fixed_source, text)
            target = resolve_translation_target(job.translation_target or "auto", detected)
            if target == detected:
                return detected, target, text
            async with slots:
                try:
                    return detected, target, await translate(text, detected, target, job.model_id)
                except Exception:
                    logger.warning("[import] translation failed import_id=%s", job.import_id, exc_info=True)
                    return detected, target, ""  # 원문은 남긴다 — 화면에서 다시 번역할 수 있다

        # 번역은 동시에, 저장·송신은 원래 순서대로
        tasks = [asyncio.create_task(translate_one(s.text)) for s in segments]
        try:
            for index, (segment, task) in enumerate(zip(segments, tasks)):
                detected, target, translated = await task
                message = {
                    "id": generate_message_id(),
                    "speaker": "speaker1",
                    "originalText": segment.text,
                    "translatedText": translated,
                    "detectedLanguage": detected,
                    "targetLanguage": target,
                    "timestamp": timestamps[index],
                    "importId": job.import_id,
                }
                await persist(job.meeting_id, message)
                saved += 1
                try:
                    await send({"type": "import_message", "meetingId": job.meeting_id,
                                "importId": job.import_id, "message": message})
                except Exception:
                    pass
                if saved % 5 == 0 or saved == total:
                    await status("translating", done=saved, total=total)
        finally:
            for task in tasks:
                task.cancel()
        await status("done", done=saved, total=total)
        logger.info("[import] done meeting_id=%s import_id=%s kind=%s saved=%d",
                    job.meeting_id, job.import_id, job.kind, saved)
    except asyncio.CancelledError:
        # 대화 비우기로 멈췄다 — 알리고 정리한 뒤 취소를 그대로 전한다
        await status("error", message="대화를 비워서 가져오기를 멈췄습니다.", done=saved)
        raise
    except ImportFailure as exc:
        await status("error", message=str(exc), done=saved)
    except Exception:
        logger.exception("[import] failed meeting_id=%s import_id=%s", job.meeting_id, job.import_id)
        await status("error", message="파일을 가져오는 중 오류가 났습니다. 잠시 후 다시 시도해 주세요.", done=saved)
    finally:
        await _delete_objects([
            job.key,
            transcript_key(job.meeting_id, job.import_id),
            # Transcribe 가 출력 위치에 쓰기 권한 확인용으로 남기는 파일
            f"meetings/{job.meeting_id}/imports/.write_access_check_file.temp",
        ])
    return saved
