"""연결이 끊기거나 문장이 오래 확정되지 않아도 말한 내용이 남는다."""
import asyncio
import base64
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from amazon_transcribe.model import Alternative, Result, Transcript, TranscriptEvent
from fastapi import WebSocketDisconnect

from app import importer, mailer, recovery, ws_handler

STREAM = "0f0f0f0f-1111-2222-3333-444444444444"
SECOND = b"\x01\x00" * 16000


def result(text, *, partial, result_id="r1"):
    return TranscriptEvent(Transcript([Result(
        result_id=result_id, is_partial=partial, language_code="en-US",
        alternatives=[Alternative(transcript=text, items=[], entities=[])],
    )]))


class FakeTranscribe:
    """세션마다 script(session, stream) 가 만든 이벤트를 내보낸다."""

    def __init__(self, script):
        self.script, self.streams = script, []

    async def start_stream_transcription(self, **kwargs):
        stream = SimpleNamespace(chunks=[], ended=asyncio.Event(), first=asyncio.Event())

        async def send_audio_event(audio_chunk):
            stream.chunks.append(audio_chunk)
            stream.first.set()

        async def end_stream():
            stream.ended.set()

        stream.input_stream = SimpleNamespace(send_audio_event=send_audio_event, end_stream=end_stream)
        stream.output_stream = self.script(len(self.streams), stream)
        self.streams.append(stream)
        return stream


@pytest.fixture
def saved(monkeypatch):
    messages = []

    async def persist(meeting_id, message, *, log_tag):
        messages.append((meeting_id, message))

    monkeypatch.setattr(ws_handler, "_persist_message", persist)
    monkeypatch.setattr(ws_handler, "_start_flush", lambda *a: None)
    for registry in (ws_handler._missed_messages, ws_handler._recoveries, ws_handler._running_imports,
                     ws_handler.active_connections):
        registry.clear()
    monkeypatch.setattr(ws_handler, "_received_audio", recovery.ReceivedAudio())
    monkeypatch.setattr(ws_handler, "_recovery_bytes", recovery.HeldBytes())
    return messages


def make_state(ws=None, **kwargs):
    # 번역하지 않는 설정(en → en)이라 Bedrock 없이 저장까지 간다
    defaults = dict(user_id="u1", meeting_id="m1", source_lang="en", translation_target="en",
                    stt_provider="transcribe", stt_ready=True)
    return ws_handler.ConnectionState(ws=ws or SimpleNamespace(send_json=AsyncMock()), **{**defaults, **kwargs})


def use(monkeypatch, script):
    fake = FakeTranscribe(script)
    monkeypatch.setattr(ws_handler, "TranscribeStreamingClient", lambda **kw: fake)
    return fake


def texts(saved):
    return [m["originalText"] for _, m in saved]


async def settle(state):
    while state.segment_tasks:
        await asyncio.gather(*list(state.segment_tasks))


async def test_unfinished_sentence_is_saved_when_the_session_ends(monkeypatch, saved):
    async def script(index, stream):
        yield result("We should postpone the", partial=True)
        yield result("We should postpone the launch", partial=True)

    use(monkeypatch, script)
    state = make_state()
    await asyncio.wait_for(ws_handler._run_transcribe_streaming(state, state.ws, "c"), 2)
    await settle(state)
    assert texts(saved) == ["We should postpone the launch"]


async def test_finalized_sentence_is_not_saved_twice(monkeypatch, saved):
    async def script(index, stream):
        yield result("We should", partial=True)
        yield result("We should wait.", partial=False)

    use(monkeypatch, script)
    state = make_state()
    await asyncio.wait_for(ws_handler._run_transcribe_streaming(state, state.ws, "c"), 2)
    await settle(state)
    assert texts(saved) == ["We should wait."]


async def test_long_sentence_rotates_the_session_without_losing_audio(monkeypatch, saved):
    monkeypatch.setattr(ws_handler, "TRANSCRIBE_MAX_PARTIAL_SECS", 0)

    async def script(index, stream):
        if index == 0:
            yield result("one", partial=True)
            yield result("one two", partial=True)
            await stream.ended.wait()
            yield result("One two.", partial=False)
        else:
            await stream.ended.wait()
            yield result("Three.", partial=False, result_id="r2")

    fake = use(monkeypatch, script)
    state = make_state()
    task = asyncio.create_task(ws_handler._run_transcribe_streaming(state, state.ws, "c"))
    await asyncio.sleep(0.02)
    for chunk in (b"a", b"b", b"c", None):
        await state.audio_queue.put(chunk)
    await asyncio.wait_for(task, 2)
    await settle(state)
    assert [s.chunks for s in fake.streams] == [[b"a"], [b"b", b"c"]]
    assert texts(saved) == ["One two.", "Three."]


async def test_rotation_keeps_the_partial_when_no_final_arrives(monkeypatch, saved):
    monkeypatch.setattr(ws_handler, "TRANSCRIBE_MAX_PARTIAL_SECS", 0)
    monkeypatch.setattr(ws_handler, "TRANSCRIBE_ROTATE_WAIT_SECS", 0.05)

    async def script(index, stream):
        if index == 0:
            yield result("still talking", partial=True)
            yield result("still talking about it", partial=True)
            await asyncio.sleep(60)
        await stream.ended.wait()

    use(monkeypatch, script)
    state = make_state()
    task = asyncio.create_task(ws_handler._run_transcribe_streaming(state, state.ws, "c"))
    await asyncio.sleep(0.02)
    await state.audio_queue.put(b"a")
    await asyncio.sleep(0.1)
    await state.audio_queue.put(None)
    await asyncio.wait_for(task, 2)
    await settle(state)
    assert texts(saved) == ["still talking about it"]


class Socket:
    """대본대로 메시지를 주고, 끝나면 연결이 끊긴다."""

    def __init__(self, *messages, before_drop=None):
        self.messages, self.before_drop = list(messages), before_drop
        self.sent, self.closed = [], False

    async def accept(self):
        pass

    async def receive_json(self):
        if self.messages:
            return self.messages.pop(0)
        if self.before_drop:
            await self.before_drop()
        self.closed = True
        raise WebSocketDisconnect(1006)

    async def send_json(self, data):
        if self.closed:
            raise WebSocketDisconnect(1006)
        self.sent.append(data)


@pytest.fixture
def signed_in(monkeypatch):
    monkeypatch.setattr(ws_handler, "_authenticate", AsyncMock(return_value=("u1", "")))
    monkeypatch.setattr(ws_handler, "owns_meeting", AsyncMock(return_value=True))


START = {"action": "startRecording", "sttProvider": "transcribe", "meetingId": "m1",
         "sourceLang": "en", "translationTarget": "en"}


async def test_disconnect_saves_waiting_sentences_and_resends_them_on_resume(monkeypatch, saved, signed_in):
    ready = asyncio.Event()

    async def script(index, stream):
        yield result("First point", partial=False)  # 문장 부호가 없어 병합 대기
        yield result("second point is", partial=True, result_id="r2")
        ready.set()
        await stream.ended.wait()

    use(monkeypatch, script)
    first = Socket(START, before_drop=ready.wait)
    await asyncio.wait_for(ws_handler.ws_endpoint(first, "m1"), 3)
    assert texts(saved) == ["First point second point is"]
    assert not ws_handler.active_connections

    second = Socket({"action": "resume"})
    await asyncio.wait_for(ws_handler.ws_endpoint(second, "m1"), 3)
    events = [m for m in second.sent if m["type"] == "import_message"]
    assert [e["message"]["originalText"] for e in events] == ["First point second point is"]
    assert events[0]["meetingId"] == "m1"
    assert not ws_handler._missed_messages


async def test_restart_after_idle_session_keeps_sentence_waiting_for_merge(monkeypatch, saved):
    async def script(index, stream):
        await stream.ended.wait()
        return
        yield

    use(monkeypatch, script)
    state = make_state(seg_buffer=[("waiting", "speaker1", "en")])
    state.transcribe_task = asyncio.create_task(asyncio.sleep(0))
    await state.transcribe_task
    await ws_handler._feed_stt(state, "c", b"\0" * 6400)
    await settle(state)
    state.transcribe_task.cancel()
    assert texts(saved) == ["waiting"]


# ─── 끊긴 동안의 녹음 ─────────────────────────────────────────────────────────

def chunk(seq, captured, *, action="recoverAudio", pcm=SECOND, sent=None):
    return {"action": action, "audioStream": STREAM, "audioSeq": seq, "meetingId": "m1",
            "capturedAt": captured, "sentAt": sent or captured + 60_000,
            "audioData": base64.b64encode(ws_handler._pcm_wav(pcm)).decode(),
            "sourceLang": "en", "translationTarget": "en"}


@pytest.fixture
def recovered(monkeypatch):
    jobs, parts = [], []

    async def run_import(job, **kwargs):
        jobs.append(job)

    monkeypatch.setattr(importer, "run_import", run_import)
    monkeypatch.setattr(ws_handler.audio_store, "put_wav", AsyncMock())

    def start_upload(meeting, conn, pcm, started):
        parts.append((meeting, len(pcm), started))
        return asyncio.create_task(asyncio.sleep(0))

    monkeypatch.setattr(ws_handler, "_start_upload", start_upload)
    return SimpleNamespace(jobs=jobs, parts=parts)


async def test_recovered_audio_is_archived_and_transcribed_at_its_real_time(saved, signed_in, recovered):
    base = 1_700_000_000_000
    before = datetime.now(timezone.utc)
    ws = Socket(*[chunk(i, base + i * 1000, sent=base + 60_000) for i in range(3)],
                {"action": "recoverEnd", "audioStream": STREAM, "meetingId": "m1"})
    await ws_handler.ws_endpoint(ws, "m1")
    await asyncio.sleep(0.01)
    assert [m["audioSeq"] for m in ws.sent if m["type"] == "recover_ack"] == [0, 1, 2]
    [(meeting, size, started)] = recovered.parts
    assert (meeting, size) == ("m1", 3 * len(SECOND))
    # 브라우저 시계가 틀려도 '60초 전에 녹음'이라는 차이만 쓴다
    assert abs(started - (before - timedelta(seconds=60))) < timedelta(seconds=2)
    assert [j.started_at for j in recovered.jobs] == [started]


async def test_chunk_already_received_live_is_acknowledged_but_not_repeated(
    saved, signed_in, recovered, transcribe_sessions,
):
    base = 1_700_000_000_000
    live = Socket(START, {**chunk(0, base), "action": "sendAudio"}, {"action": "ping"})
    await ws_handler.ws_endpoint(live, "m1")
    assert [m["audioSeq"] for m in live.sent if m["type"] == "pong"] == [0]
    again = Socket(chunk(0, base), chunk(1, base + 1000),
                   {"action": "recoverEnd", "audioStream": STREAM, "meetingId": "m1"})
    await ws_handler.ws_endpoint(again, "m1")
    assert [m["audioSeq"] for m in again.sent if m["type"] == "recover_ack"] == [0, 1]
    assert [size for _, size, _ in recovered.parts] == [len(SECOND)]


async def test_recovery_continues_across_another_disconnect_and_finishes_when_idle(
    monkeypatch, saved, signed_in, recovered,
):
    monkeypatch.setattr(recovery, "IDLE_SECS", 0.05)
    base = 1_700_000_000_000
    await ws_handler.ws_endpoint(Socket(chunk(0, base)), "m1")
    await ws_handler.ws_endpoint(Socket(chunk(1, base + 1000, sent=base + 60_000)), "m1")
    assert not recovered.parts
    await asyncio.sleep(0.1)
    assert [size for _, size, _ in recovered.parts] == [2 * len(SECOND)]


async def test_rejected_chunk_is_acknowledged_with_a_reason(monkeypatch, saved, signed_in, recovered):
    monkeypatch.setattr(ws_handler, "owns_meeting", AsyncMock(return_value=False))
    ws = Socket(chunk(0, 1_700_000_000_000))
    await ws_handler.ws_endpoint(ws, "m1")
    [ack] = [m for m in ws.sent if m["type"] == "recover_ack"]
    assert ack["error"]
    assert not ws_handler._recoveries


async def test_ownership_lookup_failure_leaves_the_chunk_in_the_browser(monkeypatch, saved, signed_in, recovered):
    monkeypatch.setattr(ws_handler, "owns_meeting", AsyncMock(side_effect=RuntimeError("ddb")))
    ws = Socket(chunk(0, 1_700_000_000_000))
    await ws_handler.ws_endpoint(ws, "m1")
    assert [m.get("retry") for m in ws.sent if m["type"] == "recover_ack"] == [True]


async def test_ending_waits_for_recovered_speech(monkeypatch, saved, recovered):
    done = []

    async def slow():
        await asyncio.sleep(0.02)
        done.append(True)

    ws_handler._track_import("m1", slow())
    assert await ws_handler._wait_recoveries("m1") is True
    assert done == [True]
    assert await ws_handler._wait_recoveries("m1") is False


def test_runs_split_on_missing_chunks_and_pauses():
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    at = lambda s: start + timedelta(seconds=s)
    chunks = {5: (at(5), SECOND), 1: (at(1), SECOND), 2: (at(2), SECOND), 6: (at(60), SECOND)}
    runs = recovery.split_runs(chunks)
    assert [(s, len(p) // len(SECOND)) for s, p in runs] == [(at(1), 2), (at(5), 1), (at(60), 1)]


async def test_limits_count_every_stream_of_the_user(monkeypatch, saved, signed_in, recovered):
    monkeypatch.setattr(recovery, "MAX_BYTES", len(SECOND))
    base = 1_700_000_000_000
    ws = Socket(chunk(0, base), {**chunk(0, base), "audioStream": STREAM.replace("0f", "1a")})
    await ws_handler.ws_endpoint(ws, "m1")
    first, second = [m for m in ws.sent if m["type"] == "recover_ack"]
    assert "error" not in first and second["error"]
    assert len(ws_handler._recoveries) == 1


async def test_memory_is_counted_until_uploaded_and_one_user_uses_one_slot(monkeypatch, saved, recovered):
    uploaded, finish, running = asyncio.Event(), asyncio.Event(), []

    async def put_wav(key, wav):
        await uploaded.wait()

    async def run_import(job, **kwargs):
        running.append(job)
        await finish.wait()

    monkeypatch.setattr(ws_handler.audio_store, "put_wav", put_wav)
    monkeypatch.setattr(importer, "run_import", run_import)
    monkeypatch.setattr(recovery, "MAX_BYTES", 2 * len(SECOND))
    now = datetime.now(timezone.utc)
    for name in ("a", "b"):
        item = ws_handler._recoveries[("u1", "m1", name)] = recovery.Recovery("u1", "m1")
        item.add(0, 1000, 1000, SECOND, now)
        ws_handler._recovery_bytes.add("u1", item.size)
        ws_handler._finish_recovery(("u1", "m1", name))
    await asyncio.sleep(0.01)
    assert ws_handler._recovery_bytes.user_full("u1", 1)  # 더 모으지 않아도 아직 메모리에 있다
    uploaded.set()
    await asyncio.sleep(0.01)
    assert not ws_handler._recovery_bytes.user_full("u1", 2 * len(SECOND))
    assert len(running) == 1
    finish.set()
    await ws_handler._wait_recoveries("m1")
    assert len(running) == 2


@pytest.mark.parametrize("started", [False, True])
async def test_clearing_messages_keeps_the_recording_and_frees_memory(
    monkeypatch, saved, signed_in, recovered, started,
):
    archived, deleted, gate = [], [], asyncio.Event()

    async def archive(size):
        await gate.wait()
        archived.append(size)

    monkeypatch.setattr(ws_handler, "_start_upload",
                        lambda meeting, conn, pcm, at: asyncio.create_task(archive(len(pcm))))
    monkeypatch.setattr(importer, "delete_objects", AsyncMock(side_effect=deleted.extend))
    monkeypatch.setattr(importer, "run_import", AsyncMock(side_effect=asyncio.Event().wait))
    monkeypatch.setattr(ws_handler.message_store, "clear_messages", AsyncMock(return_value=0))

    class Ddb:
        async def __aenter__(self):
            return None

        async def __aexit__(self, *exc):
            pass

    monkeypatch.setattr(ws_handler, "dynamodb_client", Ddb)
    state = make_state()
    base = 1_700_000_000_000
    for seq in (0, 5):  # 두 구간 — 하나는 받아쓰는 중, 하나는 대기
        await ws_handler._handle_recover_audio(state, state.ws, chunk(seq, base + seq * 1000))
    if started:
        ws_handler._finish_recovery(("u1", "m1", STREAM))
        await asyncio.sleep(0.01)
    await ws_handler._handle_clear_messages(state, state.ws, {"meetingId": "m1"})
    assert ws_handler._recovery_bytes._by_user  # 아직 올리는 중
    gate.set()
    await asyncio.sleep(0.01)
    assert archived == [len(SECOND)] * 2
    assert not ws_handler._recovery_bytes._by_user
    assert len(deleted) == (1 if started else 0)


async def test_cancelling_before_the_task_runs_still_frees_memory(monkeypatch, saved, recovered):
    item = ws_handler._recoveries[("u1", "m1", "a")] = recovery.Recovery("u1", "m1")
    item.add(0, 1000, 1000, SECOND, datetime.now(timezone.utc))
    ws_handler._recovery_bytes.add("u1", item.size)
    ws_handler._finish_recovery(("u1", "m1", "a"))
    for task in list(ws_handler._running_imports["m1"]):
        task.cancel()
    await asyncio.sleep(0.01)
    assert not ws_handler._recovery_bytes._by_user


async def test_empty_audio_is_rejected(saved, signed_in, recovered):
    ws = Socket(chunk(0, 1_700_000_000_000, pcm=b""))
    await ws_handler.ws_endpoint(ws, "m1")
    assert [bool(m.get("error")) for m in ws.sent if m["type"] == "recover_ack"] == [True]


async def test_a_full_server_asks_the_browser_to_retry(monkeypatch, saved, signed_in, recovered):
    monkeypatch.setattr(recovery, "MAX_TOTAL_BYTES", 0)
    ws = Socket(chunk(0, 1_700_000_000_000))
    await ws_handler.ws_endpoint(ws, "m1")
    assert [m.get("retry") for m in ws.sent if m["type"] == "recover_ack"] == [True]
    assert not ws_handler._recoveries


@pytest.mark.parametrize("segments, expected", [
    ([importer.Segment(1.5, "Hello."), importer.Segment(9, "Bye.")], ["10:00:01.500000", "10:00:09"]),
    ([], []),
])
async def test_import_places_recovered_speech_at_capture_time(monkeypatch, segments, expected):
    monkeypatch.setattr(importer, "_object_size", AsyncMock(return_value=10))
    monkeypatch.setattr(importer, "delete_objects", AsyncMock())
    monkeypatch.setattr(importer, "transcribe_file", AsyncMock(return_value=segments))
    stored, events = [], []

    async def persist(meeting_id, message):
        stored.append(message["timestamp"])

    async def send(payload):
        events.append(payload)

    job = importer.ImportJob("m1", "i1", "gap", "audio", "wav", "k", "en", "en",
                             started_at=datetime(2026, 1, 1, 10, tzinfo=timezone.utc))
    await importer.run_import(job, send=send, translate=AsyncMock(), persist=persist)
    assert stored == [f"2026-01-01T{t}+00:00" for t in expected]
    assert events[-1]["phase"] == "done"


@pytest.mark.parametrize("production", [True, False])
async def test_recipient_verification_is_only_needed_in_the_ses_sandbox(monkeypatch, production):
    ses = SimpleNamespace(
        get_account=AsyncMock(return_value={"ProductionAccessEnabled": production}),
        get_email_identity=AsyncMock(return_value={"VerifiedForSendingStatus": False}),
    )

    class Client:
        async def __aenter__(self):
            return ses

        async def __aexit__(self, *exc):
            pass

    monkeypatch.setattr(mailer, "sesv2_client", Client)
    assert await mailer.email_verified("a@example.com") is production
