import asyncio
import base64
import io
import wave
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest
from fastapi import WebSocketDisconnect

from app import ws_handler
from tests.test_audio_store import s3


MID = "native-meeting"
CHUNK_ID = "719EBC9A-0D77-4A5D-B616-097329D41881"
CAPTURED = "2026-12-14T01:02:03.456Z"
PCM = b"\x00\x10" * 2000


def audio(pcm=PCM, rate=16000):
    data = io.BytesIO()
    with wave.open(data, "wb") as wav:
        wav.setparams((1, 2, rate, 0, "NONE", ""))
        wav.writeframes(pcm)
    return base64.b64encode(data.getvalue()).decode()


def pcm12():
    data = bytearray(base64.b64decode(audio()))
    data[34:36] = b"\x0c\x00"
    return base64.b64encode(data).decode()


def chunk(id=CHUNK_ID, captured_at=CAPTURED, **fields):
    return {
        "action": "sendNativeAudio", "meetingId": MID,
        "nativeChunk": {"id": id, "capturedAt": captured_at},
        "audioData": audio(), **fields,
    }


def start(**fields):
    return {"action": "startRecording", "nativeProtocol": 1, "sttProvider": "transcribe",
            "meetingId": MID, **fields}


STOP = {"action": "stopRecording", "nativeDrain": True}


class Socket:
    def __init__(self, actions):
        self.actions = iter([{"action": "auth", "token": "token"}, *actions])
        self.sent = []

    async def accept(self):
        pass

    async def receive_json(self):
        try:
            return next(self.actions)
        except StopIteration:
            raise WebSocketDisconnect()

    async def send_json(self, data):
        self.sent.append(data)


@pytest.fixture
def services(monkeypatch, s3):
    env = SimpleNamespace(s3=s3, started=[], recognized=[], marked=False, mark_failures=0)

    async def verify(token):
        assert token == "token"
        return "user", ""

    async def owns(user, mid):
        return user == "user" and mid == MID

    @asynccontextmanager
    async def ddb():
        async def update_item(**kwargs):
            assert kwargs["Key"] == {"meetingId": {"S": MID}}
            if env.mark_failures:
                env.mark_failures -= 1
                raise ConnectionError()
            env.marked = True
        yield SimpleNamespace(update_item=update_item)

    async def recognize(state, ws, connection_id):
        env.started.append(state.meeting_id)
        while (pcm := await state.audio_queue.get()) is not None:
            env.recognized.append(pcm)
            state.seg_buffer.append(("hello", "local", "en"))

    async def segment(ws, text, speaker, lang, state, timestamp):
        await asyncio.sleep(0)
        await ws.send_json({"type": "subtitle_stream", "phase": "done", "originalText": text})

    monkeypatch.setattr(ws_handler, "verify_id_token_async", verify)
    monkeypatch.setattr(ws_handler, "owns_meeting", owns)
    monkeypatch.setattr(ws_handler, "dynamodb_client", ddb)
    monkeypatch.setattr(ws_handler, "_run_transcribe_streaming", recognize)
    monkeypatch.setattr(ws_handler, "_process_segment", segment)
    monkeypatch.setattr(ws_handler, "_audio_marked", set())
    return env


async def connect(actions, query=MID):
    ws = Socket(actions)
    await ws_handler.ws_endpoint(ws, meetingId=query)
    return ws.sent


def parts(env):
    return {k: v for k, v in env.s3.objects.items() if "/parts/" in k}


@pytest.mark.parametrize("native", [True, False])
async def test_schedule_uses_capture_time_even_if_socket_opens_later(services, monkeypatch, native):
    calls = []

    async def resolve(mid, owner, transcript, windows, zone, *, mode):
        calls.append((mid, owner, transcript, windows, zone, mode))
        return {"revision": "r1"}

    monkeypatch.setattr(ws_handler.config, "NOTION_FUNCTION", "notion")
    monkeypatch.setattr(ws_handler, "resolve_schedule", resolve)
    options = {"timeZone": "Asia/Seoul"}
    if native:
        events = await connect([start(**options), chunk(), chunk(), STOP])
    else:
        options.update(action="startRecording", meetingId=MID, sttProvider="transcribe",
                       recordingStartedAt=CAPTURED)
        events = await connect([options, options, {"action": "stopRecording"}])
    assert len(calls) == 1
    mid, owner, transcript, windows, zone, mode = calls[0]
    assert (mid, owner, transcript, zone, mode) == (MID, "user", "", "Asia/Seoul", "recordingStart")
    assert windows == [{"start": "2026-12-14T01:02:03.456000+00:00",
                        "end": "2026-12-14T01:02:03.457000+00:00"}]
    assert {"type": "schedule_lookup", "meetingId": MID, "status": "searching"} in events
    assert {"type": "schedule_updated", "meetingId": MID, "schedule": {"revision": "r1"}} in events


async def test_reconnect_reacknowledges_durable_chunk_and_drains_subtitles_once(services):
    first = await connect([start(), chunk(), STOP])
    assert [e["type"] for e in first] == [
        "native_audio_ready", "native_audio_ack", "subtitle_stream", "native_audio_stopped",
    ]
    assert first[1]["id"] == CHUNK_ID
    assert services.marked
    original = parts(services)
    assert list(original.values())[0][0] == PCM
    assert list(original)[0].startswith(f"meetings/{MID}/parts/20261214T010203456000Z-")
    assert len(original) == 1
    replay = await connect([start(), chunk(), STOP])
    assert [e["type"] for e in replay] == ["native_audio_ready", "native_audio_ack", "native_audio_stopped"]
    assert parts(services) == original
    assert services.recognized == [PCM]


@pytest.mark.parametrize(("query", "fields"), [
    ("other", {"meetingId": "other"}), (None, {}), (MID, {"meetingId": "other"}),
    (MID, {"nativeProtocol": True}), (MID, {"nativeProtocol": 2}), (MID, {"nativeRecordingId": "../bad"}),
])
async def test_native_start_requires_correct_protocol_and_owned_bound_meeting(services, query, fields):
    events = await connect([start(**fields), chunk(), STOP], query=query)
    assert "native_audio_error" in [e["type"] for e in events]
    assert not any(e["type"] in ("native_audio_ready", "native_audio_ack") for e in events)
    assert services.started == []
    assert parts(services) == {}


async def test_failed_ownership_lookup_can_be_retried_without_opening_stt(services, monkeypatch):
    async def unavailable(user, mid):
        raise ConnectionError()

    monkeypatch.setattr(ws_handler, "owns_meeting", unavailable)
    events = await connect([start()])
    assert len(events) == 1
    assert events[0]["type"] == "native_audio_error" and events[0]["retryable"]
    assert services.started == []


@pytest.mark.parametrize("bad", [
    chunk(meetingId="other"), chunk(nativeChunk=None), chunk(id="../bad"),
    chunk(captured_at="2026-02-30T10:20:30.000Z"), chunk(captured_at="2026-12-14T01:02:03"),
    chunk(audioData="!!"), chunk(audioData=None), chunk(audioData=audio(b"")),
    chunk(audioData=audio(b"abc")), chunk(audioData=audio(rate=44100)),
    chunk(audioData=pcm12()), chunk(audioData=audio(b"\0\0" * 256001)), chunk(audioData=audio()[:-4]),
], ids=["meeting", "envelope", "id", "date", "zone", "base64", "missing", "empty",
        "odd", "rate", "non-pcm16", "oversized", "truncated"])
async def test_malformed_chunks_are_rejected_without_archiving_or_transcribing(services, bad):
    events = await connect([start(), bad, STOP])
    assert [e["type"] for e in events] == ["native_audio_ready", "native_audio_error", "native_audio_stopped"]
    assert events[1]["retryable"] is False
    assert parts(services) == {}
    assert services.recognized == []


async def test_native_audio_needs_start_and_is_rejected_after_stop(services):
    events = await connect([chunk(), start(), STOP, chunk()])
    assert [e["type"] for e in events] == ["native_audio_error", "native_audio_ready",
                                           "native_audio_stopped", "native_audio_error"]
    assert parts(services) == {}


async def test_repeated_native_stop_on_same_socket_acknowledges_the_finished_drain(services):
    events = await connect([start(), chunk(), STOP, STOP])
    assert [event["type"] for event in events][-2:] == ["native_audio_stopped", "native_audio_stopped"]
    assert services.recognized == [PCM]


async def test_conflicting_replays_cannot_overwrite_or_create_another_part(services):
    events = await connect([start(), chunk(), chunk(audioData=audio(b"\x00\xff" * 2000)),
                            chunk(captured_at="2026-12-14T01:02:04.456Z"), STOP])
    assert [e["type"] for e in events].count("native_audio_ack") == 1
    errors = [e for e in events if e["type"] == "native_audio_error"]
    assert len(errors) == 2
    assert all(e["retryable"] is False for e in errors)
    assert [v[0] for v in parts(services).values()] == [PCM]
    assert services.recognized == [PCM]


async def test_metadata_failure_is_retried_before_ack_without_resubmitting_stt(services):
    services.mark_failures = 1
    first = await connect([start(), chunk(), STOP])
    assert not any(e["type"] == "native_audio_ack" for e in first)
    assert any(e["type"] == "native_audio_error" and e["retryable"] for e in first)
    assert not services.marked
    second = await connect([start(), chunk(), STOP])
    assert any(e["type"] == "native_audio_ack" for e in second)
    assert services.marked
    assert len(parts(services)) == 1
    assert services.recognized == [PCM]


async def test_disconnect_during_ack_still_transcribes_new_part_once(services):
    class LostAck(Socket):
        async def send_json(self, data):
            if data["type"] == "native_audio_ack":
                raise WebSocketDisconnect()
            await super().send_json(data)

    await ws_handler.ws_endpoint(LostAck([start(), chunk()]), meetingId=MID)
    replay = await connect([start(), chunk(), STOP])
    assert any(e["type"] == "native_audio_ack" for e in replay)
    assert len(parts(services)) == 1
    assert services.recognized == [PCM]


async def test_retry_after_pcm_put_failure_finishes_the_original_chunk(services, monkeypatch):
    put = services.s3.put_object
    fail = True

    async def unavailable(**kwargs):
        nonlocal fail
        if fail and "/parts/" in kwargs["Key"]:
            fail = False
            raise ConnectionError()
        await put(**kwargs)

    monkeypatch.setattr(services.s3, "put_object", unavailable)
    first = await connect([start(), chunk(), STOP])
    assert [e["type"] for e in first] == ["native_audio_ready", "native_audio_error", "native_audio_stopped"]
    assert not parts(services)
    assert services.recognized == []
    second = await connect([start(), chunk(), STOP])
    assert any(e["type"] == "native_audio_ack" for e in second)
    assert [v[0] for v in parts(services).values()] == [PCM]
    assert services.recognized == [PCM]


async def test_unavailable_batch_provider_still_archives_and_falls_back_to_transcribe(services, monkeypatch):
    async def unavailable(provider, connection):
        return {"provider": provider, "status": "starting"}

    monkeypatch.setattr(ws_handler.config, "QWEN_ASR_ENDPOINT", "test")
    monkeypatch.setattr(ws_handler.config, "QWEN_ASR_INFERENCE_COMPONENT", "test-ic")
    monkeypatch.setattr(ws_handler.capacity, "start_session", unavailable)
    events = await connect([start(sttProvider="qwen3-asr"), chunk(), STOP])
    assert [e["type"] for e in events] == [
        "stt_fallback", "native_audio_ready", "native_audio_ack", "subtitle_stream", "native_audio_stopped",
    ]
    assert [v[0] for v in parts(services).values()] == [PCM]


async def test_multi_second_native_part_is_fed_to_transcribe_in_legal_audio_events(services):
    pcm = b"\x01\x02" * 40001
    await connect([start(), chunk(audioData=audio(pcm)), STOP])
    assert b"".join(services.recognized) == pcm
    assert max(map(len, services.recognized)) <= 32000
    assert [v[0] for v in parts(services).values()] == [pcm]


async def test_reconnect_waits_for_previous_recorder_to_save_final_without_stopping_another(services, monkeypatch):
    lost_ack, idle_ready = asyncio.Event(), asyncio.Event()
    saving, release_save, saved = asyncio.Event(), asyncio.Event(), asyncio.Event()
    recording_id = "d008c874-c9cb-4b1c-ad46-1406c24078ad"
    unrelated_id = "4ad92ff0-4f3f-47d4-96be-7ca321c7ac63"

    class OpenSocket(Socket):
        def __init__(self, actions, notification, event_type):
            super().__init__(actions)
            self.notification = notification
            self.event_type = event_type
            self.disconnect = asyncio.Event()

        async def receive_json(self):
            try:
                return next(self.actions)
            except StopIteration:
                await self.disconnect.wait()
                raise WebSocketDisconnect()

        async def close(self, **kwargs):
            self.disconnect.set()

        async def send_json(self, data):
            if data["type"] == self.event_type:
                self.notification.set()
            await super().send_json(data)

    async def save(ws, text, speaker, language, state, timestamp):
        saving.set()
        await release_save.wait()
        saved.set()

    monkeypatch.setattr(ws_handler, "_process_segment", save)
    first = OpenSocket([start(nativeRecordingId=recording_id), chunk()], lost_ack, "native_audio_ack")
    unrelated = OpenSocket([start(nativeRecordingId=unrelated_id)], idle_ready, "native_audio_ready")
    old = asyncio.create_task(ws_handler.ws_endpoint(first, meetingId=MID))
    other = asyncio.create_task(ws_handler.ws_endpoint(unrelated, meetingId=MID))
    replay = None
    try:
        await asyncio.wait_for(asyncio.gather(lost_ack.wait(), idle_ready.wait()), 1)
        replay = asyncio.create_task(connect([start(nativeRecordingId=recording_id), chunk(), STOP]))
        await asyncio.wait_for(saving.wait(), 1)
        assert not replay.done()
        release_save.set()
        events = await asyncio.wait_for(replay, 1)
        assert saved.is_set()
        assert events[-1]["type"] == "native_audio_stopped"
        assert services.recognized == [PCM]
        assert not other.done()
        await asyncio.wait_for(old, 1)
    finally:
        release_save.set()
        first.disconnect.set()
        unrelated.disconnect.set()
        await asyncio.gather(old, other, *([replay] if replay else []), return_exceptions=True)


async def test_slow_native_save_returns_retryable_stop_and_survives_connection_cancellation(services, monkeypatch):
    release_save, timed_out, saved = asyncio.Event(), asyncio.Event(), asyncio.Event()
    recording_id = "5e61efc1-4c28-4e7b-839c-4355406d2116"

    async def save(*args):
        await release_save.wait()
        saved.set()

    class SlowStop(Socket):
        async def send_json(self, data):
            await super().send_json(data)
            if data["type"] == "native_audio_error":
                timed_out.set()

    monkeypatch.setattr(ws_handler, "_process_segment", save)
    monkeypatch.setattr(ws_handler, "NATIVE_DRAIN_WAIT_SECS", 0.02)
    ws = SlowStop([start(nativeRecordingId=recording_id), chunk(), STOP])
    connection = asyncio.create_task(ws_handler.ws_endpoint(ws, meetingId=MID))
    try:
        await asyncio.wait_for(timed_out.wait(), 1)
        assert ws.sent[-1]["retryable"]
        assert not any(event["type"] == "native_audio_stopped" for event in ws.sent)
        connection.cancel()
        await asyncio.gather(connection, return_exceptions=True)
        assert all(state.ws is not ws for state in ws_handler.active_connections.values())
        release_save.set()
        await asyncio.wait_for(saved.wait(), 1)
        assert (await connect([start(nativeRecordingId=recording_id), STOP]))[-1]["type"] == "native_audio_stopped"
    finally:
        release_save.set()
        await asyncio.gather(connection, return_exceptions=True)
