"""importer — 파일 가져오기: 나누기·Transcribe 결과 해석·실행 순서."""
import asyncio
from datetime import datetime, timedelta, timezone

import pytest

from app import importer
from app.importer import ImportFailure, ImportJob, Segment


def test_classify():
    assert importer.classify("회의록.TXT") == ("text", "txt")
    assert importer.classify("a.b.m4a") == ("audio", "m4a")
    with pytest.raises(ImportFailure):
        importer.classify("slides.pptx")
    with pytest.raises(ImportFailure):
        importer.classify("noext")


def test_split_text_lines_when_no_blank_lines():
    assert importer.split_text("첫 줄\n\n".strip() + "\n둘째 줄\r\n셋째 줄") == ["첫 줄", "둘째 줄", "셋째 줄"]


def test_split_text_paragraphs_join_wrapped_lines():
    text = "first line\nwrapped tail.\n\nsecond para"
    assert importer.split_text(text) == ["first line wrapped tail.", "second para"]


def test_split_text_keeps_finished_lines_apart_inside_paragraphs():
    text = "오늘 회의는 일정을 정리합니다.\n\nWe agreed on the beta.\n한 줄씩 적은 대화록도 됩니다.\nwrapped line\ncontinues here"
    assert importer.split_text(text) == [
        "오늘 회의는 일정을 정리합니다.",
        "We agreed on the beta.",
        "한 줄씩 적은 대화록도 됩니다.",
        "wrapped line continues here",
    ]


def test_split_text_chunks_long_paragraph_on_sentences():
    sentence = "가" * 300 + "."
    chunks = importer.split_text(f"{sentence} {sentence} {sentence}")
    assert len(chunks) == 3
    assert all(len(c) <= importer.MAX_SEGMENT_CHARS for c in chunks)


def test_split_text_hard_splits_one_huge_sentence():
    chunks = importer.split_text("x" * 1200)
    assert [len(c) for c in chunks] == [500, 500, 200]


def test_split_text_strips_subtitle_markup():
    srt = "1\n00:00:01,000 --> 00:00:02,000\n<i>Hello</i> there\n\n2\n00:00:03,000 --> 00:00:04,000\n안녕하세요\n"
    assert importer.split_text(srt, "srt") == ["Hello there", "안녕하세요"]
    vtt = "WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n"
    assert importer.split_text(vtt, "vtt") == ["Hi"]


def test_decode_text_cp949_fallback():
    assert importer.decode_text("한글".encode("cp949")) == "한글"
    assert importer.decode_text("﻿abc".encode("utf-8")) == "abc"


def test_parse_transcript_prefers_audio_segments():
    doc = {"results": {"audio_segments": [
        {"start_time": "0.5", "transcript": "Hello."},
        {"start_time": "3.0", "transcript": " "},
    ], "items": []}}
    assert importer.parse_transcript(doc) == [Segment(0.5, "Hello.")]


def test_parse_transcript_items_fallback():
    items = [
        {"type": "pronunciation", "start_time": "0.1", "alternatives": [{"content": "Hi"}]},
        {"type": "punctuation", "alternatives": [{"content": "."}]},
        {"type": "pronunciation", "start_time": "1.0", "alternatives": [{"content": "Next"}]},
    ]
    assert importer.parse_transcript({"results": {"items": items}}) == [Segment(0.1, "Hi."), Segment(1.0, "Next")]


def test_group_audio_segments():
    long_sentence = "a" * 130 + "."
    segments = [
        Segment(0.0, "short"), Segment(0.5, "tail."),       # 짧은 쉼 → 묶임
        Segment(5.0, long_sentence), Segment(5.5, "next"),  # 긴 쉼 → 새 발화, 긴 문장 끝 → 새 발화
    ]
    grouped = importer.group_audio_segments(segments)
    assert [g.text for g in grouped] == ["short tail.", long_sentence, "next"]
    assert [g.start for g in grouped] == [0.0, 5.0, 5.5]


def test_message_timestamps_end_before_now_and_follow_last_message():
    now = datetime(2026, 12, 11, tzinfo=timezone.utc)
    ts = [datetime.fromisoformat(t) for t in importer.message_timestamps(3, now)]
    assert ts == sorted(ts) and ts[-1] < now
    # 마지막 발화가 지금 직전이면 그 뒤로 민다
    after = now - timedelta(microseconds=500)
    ts = [datetime.fromisoformat(t) for t in importer.message_timestamps(3, now, after)]
    assert ts[0] > after and ts == sorted(ts)


async def no_latest(meeting_id):
    return None


@pytest.fixture
def fake_s3(monkeypatch):
    store = {}
    deleted = []

    async def size(key):
        if key not in store:
            raise ImportFailure("없음")
        return len(store[key])

    async def read(key, limit=None):
        data = store[key]
        if limit is not None and len(data) > limit:
            raise ImportFailure("파일이 너무 큽니다.")
        return data

    async def delete(keys):
        deleted.extend(keys)

    monkeypatch.setattr(importer, "_object_size", size)
    monkeypatch.setattr(importer, "_read_object", read)
    monkeypatch.setattr(importer, "delete_objects", delete)
    return store, deleted


def _job(kind="text", ext="txt", **kw):
    return ImportJob(meeting_id="m1", import_id="a" * 32, file_name=f"f.{ext}", kind=kind, ext=ext,
                     key=f"meetings/m1/imports/{'a' * 32}.{ext}", **kw)


def test_run_import_text_translates_and_persists_in_order(fake_s3):
    store, deleted = fake_s3
    job = _job(source_lang="auto", translation_target="auto", model_id="model")
    store[job.key] = "Hello there\n안녕하세요\nslow one".encode()
    sent, saved = [], []

    async def translate(text, source, target, model):
        if text == "Hello there":
            await asyncio.sleep(0.01)  # 늦게 끝나도 순서는 유지된다
        return f"<{target}>{text}"

    async def persist(meeting_id, message):
        saved.append(message)

    async def send(payload):
        sent.append(payload)

    count = asyncio.run(importer.run_import(job, send=send, translate=translate, persist=persist, latest=no_latest))
    assert count == 3
    assert [m["originalText"] for m in saved] == ["Hello there", "안녕하세요", "slow one"]
    assert [m["detectedLanguage"] for m in saved] == ["en", "ko", "en"]
    assert [m["translatedText"] for m in saved] == ["<ko>Hello there", "<en>안녕하세요", "<ko>slow one"]
    assert all(m["importId"] == job.import_id for m in saved)
    assert [p["message"]["id"] for p in sent if p["type"] == "import_message"] == [m["id"] for m in saved]
    statuses = [p for p in sent if p["type"] == "import_status"]
    assert statuses[0]["phase"] == "reading"
    assert statuses[-1] == {**statuses[-1], "phase": "done", "done": 3, "total": 3}
    assert job.key in deleted


def test_run_import_skips_translation_when_target_matches(fake_s3):
    store, _ = fake_s3
    job = _job(source_lang="auto", translation_target="ko")
    store[job.key] = "한국어 문장".encode()
    saved = []

    async def translate(*a):
        raise AssertionError("번역하지 않아야 한다")

    async def persist(meeting_id, message):
        saved.append(message)

    async def send(payload):
        pass

    asyncio.run(importer.run_import(job, send=send, translate=translate, persist=persist, latest=no_latest))
    assert saved[0]["translatedText"] == "한국어 문장"


def test_run_import_reports_errors_and_keeps_going_on_translation_failure(fake_s3):
    store, _ = fake_s3
    sent = []

    async def send(payload):
        sent.append(payload)

    async def persist(meeting_id, message):
        pass

    async def broken_translate(*a):
        raise RuntimeError("bedrock down")

    # 빈 파일 → 사용자용 오류
    empty = _job()
    store[empty.key] = b"\n\n"
    asyncio.run(importer.run_import(empty, send=send, translate=broken_translate, persist=persist, latest=no_latest))
    assert sent[-1]["phase"] == "error" and "내용" in sent[-1]["message"]

    # 번역 실패 → 원문만 저장하고 완료
    sent.clear()
    job = _job()
    store[job.key] = b"hello"
    assert asyncio.run(importer.run_import(job, send=send, translate=broken_translate, persist=persist, latest=no_latest)) == 1
    assert sent[-1]["phase"] == "done"


def test_run_import_audio_uses_transcribe(fake_s3, monkeypatch):
    store, deleted = fake_s3
    job = _job(kind="audio", ext="mp3", source_lang="ko", translation_target="en")
    store[job.key] = b"ID3"

    async def fake_transcribe(j):
        return [Segment(0.0, "안녕하세요."), Segment(10.0, "다음 안건입니다.")]

    monkeypatch.setattr(importer, "transcribe_file", fake_transcribe)
    saved, sent = [], []

    async def translate(text, *a):
        return "EN"

    async def persist(meeting_id, message):
        saved.append(message)

    async def send(payload):
        sent.append(payload)

    asyncio.run(importer.run_import(job, send=send, translate=translate, persist=persist, latest=no_latest))
    assert [m["translatedText"] for m in saved] == ["EN", "EN"]
    assert sent[0]["phase"] == "transcribing"
    assert importer.transcript_key("m1", job.import_id) in deleted


class FakeTranscribe:
    def __init__(self, statuses):
        self.statuses = list(statuses)
        self.started = None
        self.deleted = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def start_transcription_job(self, **kw):
        self.started = kw

    async def get_transcription_job(self, **kw):
        status = self.statuses.pop(0)
        return {"TranscriptionJob": {"TranscriptionJobStatus": status, "FailureReason": "bad media"}}

    async def delete_transcription_job(self, **kw):
        self.deleted = True


def test_transcribe_file_polls_and_cleans_up(monkeypatch):
    fake = FakeTranscribe(["IN_PROGRESS", "COMPLETED"])
    monkeypatch.setattr(importer, "transcribe_client", lambda: fake)
    monkeypatch.setattr(importer.config, "AUDIO_BUCKET", "bucket")

    async def read(key, limit=None):
        return b'{"results": {"audio_segments": [{"start_time": "0", "transcript": "hi"}]}}'

    monkeypatch.setattr(importer, "_read_object", read)

    async def no_sleep(_):
        pass

    segs = asyncio.run(importer.transcribe_file(_job(kind="audio", ext="m4a"), sleep=no_sleep))
    assert segs == [Segment(0.0, "hi")]
    assert fake.started["MediaFormat"] == "m4a"
    assert fake.started["IdentifyMultipleLanguages"] is True
    assert fake.started["Media"]["MediaFileUri"].startswith("s3://bucket/meetings/m1/imports/")
    assert fake.deleted

    failing = FakeTranscribe(["FAILED"])
    monkeypatch.setattr(importer, "transcribe_client", lambda: failing)
    with pytest.raises(ImportFailure, match="bad media"):
        asyncio.run(importer.transcribe_file(_job(kind="audio", ext="mp3", source_lang="en"), sleep=no_sleep))
    assert failing.started["LanguageCode"] == "en-US"
    assert failing.deleted


def test_ws_upload_url_then_start_import(monkeypatch):
    from app import ws_handler

    sent = []

    async def safe_send(ws, payload):
        sent.append(payload)

    async def claim(state, meeting_id):
        return meeting_id if meeting_id == "mine" else None

    async def presign(key, content_type, size):
        assert size == 10
        return f"https://s3/{key}?ct={content_type}"

    started = []

    async def fake_run(job, **kw):
        started.append(job)
        return 0

    monkeypatch.setattr(ws_handler, "_safe_send", safe_send)
    monkeypatch.setattr(ws_handler, "_claim_meeting", claim)
    monkeypatch.setattr(importer, "presign_upload", presign)
    monkeypatch.setattr(importer, "run_import", fake_run)
    monkeypatch.setattr(ws_handler.config, "AUDIO_BUCKET", "bucket")
    state = ws_handler.ConnectionState(ws=object(), user_id="u1")
    iid = "b" * 32

    async def flow():
        await ws_handler._handle_import_upload_url(state, state.ws, {"importId": iid, "meetingId": "other", "fileName": "a.txt", "size": 3})
        assert sent[-1]["phase"] == "error"
        await ws_handler._handle_import_upload_url(state, state.ws, {"importId": iid, "meetingId": "mine", "fileName": "a.pptx", "size": 3})
        assert "형식" in sent[-1]["message"]
        await ws_handler._handle_import_upload_url(state, state.ws, {"importId": iid, "meetingId": "mine", "fileName": "a.wav", "size": 2 * 1024 ** 3})
        assert "너무 큽니다" in sent[-1]["message"]
        await ws_handler._handle_import_upload_url(state, state.ws, {"importId": iid, "meetingId": "mine", "fileName": "회의.m4a", "size": 10})
        assert sent[-1]["type"] == "import_upload_url"
        assert sent[-1]["uploadUrl"].endswith(f"meetings/mine/imports/{iid}.m4a?ct=audio/mp4")
        await ws_handler._handle_start_import(state, state.ws, {"importId": iid, "sourceLang": "ko", "translationTarget": "en", "modelId": "global.anthropic.claude-haiku-5-5"})
        await asyncio.sleep(0)
        # 같은 importId 로 다시 시작할 수 없다
        await ws_handler._handle_start_import(state, state.ws, {"importId": iid})
        assert sent[-1]["phase"] == "error"

    asyncio.run(flow())
    assert len(started) == 1
    job = started[0]
    assert (job.meeting_id, job.kind, job.source_lang, job.translation_target, job.model_id) == ("mine", "audio", "ko", "en", "global.anthropic.claude-haiku-5-5")


def test_read_object_caps_size_with_range(monkeypatch):
    calls = []

    class Body:
        def __init__(self, data):
            self.data = data

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def read(self):
            return self.data

    class FakeS3:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def get_object(self, **kw):
            calls.append(kw)
            return {"Body": Body(b"x" * 11)}  # 범위 끝(10)까지 = 11 바이트 → 한도 초과

    monkeypatch.setattr(importer, "s3_client", lambda: FakeS3())
    with pytest.raises(ImportFailure):
        asyncio.run(importer._read_object("k", 10))
    assert calls[0]["Range"] == "bytes=0-10"
