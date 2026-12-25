"""Exercise real subtitle/translation behavior across the language boundary."""
import asyncio
import json
from contextlib import asynccontextmanager
from dataclasses import replace
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import stt, ws_handler


@pytest.fixture
def translation_service(monkeypatch):
    ws = SimpleNamespace(send_json=AsyncMock())
    prompts = []
    requests = []

    async def converse_stream(**kwargs):
        # 방향은 system 에, 원문은 user 에 있다 — 둘 다 이어 붙여 검사한다
        prompts.append(kwargs["system"][0]["text"] + "\n" + kwargs["messages"][0]["content"][0]["text"])
        requests.append(kwargs)

        async def events():
            yield {"contentBlockDelta": {"delta": {"text": "Translated result."}}}

        return {"stream": events()}

    @asynccontextmanager
    async def bedrock():
        yield SimpleNamespace(converse_stream=converse_stream)

    monkeypatch.setattr(ws_handler, "bedrock_client", bedrock)
    ws.requests = requests
    return ws, prompts


def final_events(ws):
    return [call.args[0] for call in ws.send_json.call_args_list if call.args[0].get("phase") == "done"]


async def test_live_translation_can_start_before_match_and_use_updated_invite(translation_service, monkeypatch):
    ws, _ = translation_service
    state = ws_handler.ConnectionState(ws=ws, user_id="owner", meeting_id="m")
    state.schedule = ws_handler._schedule_for(state.user_id, state.meeting_id)
    snapshot = replace(state)
    gate = asyncio.Event()
    selected = {"title": "Atlas", "invitees": ["서연"], "purpose": "용어 검토"}

    async def lookup(*args, mode):
        await gate.wait()
        return {"selected": selected, "revision": "1"} if mode == "recordingStart" else {"revision": "2"}

    monkeypatch.setattr(ws_handler.config, "NOTION_FUNCTION", "notion")
    monkeypatch.setattr(ws_handler, "resolve_schedule", lookup)
    monkeypatch.setattr(ws_handler, "_persist_message", AsyncMock())
    now = datetime.now(timezone.utc)
    ws_handler._load_recording_schedule(state, now)
    pending = state.schedule.lookup
    ws_handler._load_recording_schedule(state, now)
    assert state.schedule.lookup is pending

    async def translate():
        await ws_handler._process_segment(ws, "Review Atlas.", "speaker1", "en", snapshot, "now")
        return ws.requests[-1]["messages"][0]["content"]

    original = [{"text": "<source>Review Atlas.</source>"}]
    assert await translate() == original
    gate.set()
    await pending
    context, source = await translate()
    assert json.loads(context["text"]) == selected and source == original[0]
    assert ws_handler._schedule_for("other owner", "m").selected is None
    assert ws_handler._schedule_for("owner", "other meeting").selected is None
    # Manual unlink also reaches the snapshots held by a long-lived streaming engine.
    ws_handler._load_recording_schedule(state)
    await state.schedule.lookup
    assert await translate() == original


@pytest.mark.parametrize("provider", ["whisper", "qwen3-asr", "nemotron"])
@pytest.mark.parametrize(
    "requested,reported,text,expected",
    [
        ("ko", "en-US", "The release is ready for review.", "en"),
        ("en", "Korean", "배포 검토를 시작하겠습니다.", "ko"),
    ],
)
async def test_detected_speech_survives_a_different_input_preference(
    monkeypatch, translation_service, provider, requested, reported, text, expected,
):
    ws, prompts = translation_service
    state = ws_handler.ConnectionState(ws=ws, stt_provider=provider, source_lang=requested)
    state.translation_target = "auto"

    async def transcribe(*args):
        return stt.STTResult(text, reported)

    monkeypatch.setattr(ws_handler, "transcribe_audio", transcribe)
    await ws_handler._process_buffered_audio(ws, b"audio", state, "test")

    finals = final_events(ws)
    assert len(finals) == 1
    assert finals[0]["originalText"] == text
    assert finals[0]["detectedLanguage"] == expected
    assert ("English text to Korean" if expected == "en" else "Korean text to English") in prompts[0]
    stt_event = next(call.args[0] for call in ws.send_json.call_args_list if call.args[0].get("phase") == "stt")
    assert stt_event["detectedLanguage"] == expected


@pytest.mark.parametrize(
    "source,destination,expected",
    [
        ("ko", "auto", "Korean text to English"),
        ("en", "auto", "English text to Korean"),
        ("ko", "en", "Korean text to English"),
        ("en", "ko", "English text to Korean"),
    ],
)
async def test_independent_destination_controls_the_translation_prompt(
    translation_service, source, destination, expected,
):
    ws, prompts = translation_service
    state = ws_handler.ConnectionState(ws=ws, source_lang="auto")
    state.translation_target = destination
    await ws_handler._process_segment(ws, "회의 준비 / meeting preparation", "speaker1", source, state, "now")
    assert len(prompts) == 1
    assert expected in prompts[0]
    assert final_events(ws)[0]["translatedText"] == "Translated result."


@pytest.mark.parametrize("language,text", [
    ("ko", "검토를 완료했습니다."),
    ("en", "The review is complete."),
])
async def test_same_language_destination_preserves_original_and_still_saves(
    monkeypatch, translation_service, language, text,
):
    ws, prompts = translation_service
    state = ws_handler.ConnectionState(ws=ws, source_lang="auto", meeting_id="meeting")
    state.translation_target = language
    saved = []

    async def transact_write_items(**kwargs):
        saved.append(kwargs)

    @asynccontextmanager
    async def dynamodb():
        yield SimpleNamespace(transact_write_items=transact_write_items)

    monkeypatch.setattr(ws_handler, "dynamodb_client", dynamodb)
    await ws_handler._process_segment(ws, text, "speaker1", language, state, "now")

    assert prompts == []
    assert final_events(ws)[0]["translatedText"] == text
    record = saved[0]["TransactItems"][0]["Put"]["Item"]
    assert record["originalText"]["S"] == record["translatedText"]["S"] == text
    assert record["detectedLanguage"]["S"] == language
    assert record["targetLanguage"]["S"] == language
    assert final_events(ws)[0]["targetLanguage"] == language


async def test_manual_same_language_destination_preserves_original(translation_service):
    ws, prompts = translation_service
    await ws_handler._retranslate_segment(
        ws, "message", "검토를 완료했습니다.", "speaker1", "ko", "ko", "model", "now",
    )
    assert prompts == []
    assert final_events(ws)[0]["translatedText"] == "검토를 완료했습니다."


async def test_subtitles_and_filtered_speech_are_not_logged(translation_service, caplog):
    caplog.set_level("INFO", logger=ws_handler.__name__)
    ws, _ = translation_service
    text = "Internal meeting example"
    state = ws_handler.ConnectionState(ws=ws)
    await ws_handler._process_segment(ws, text, "speaker1", "en", state, "now")
    await ws_handler._retranslate_segment(ws, "message", text, "speaker1", "en", "ko", "model", "now")
    assert not ws_handler._apply_segment_filters("[" + text + "]", "en")
    assert final_events(ws)[-1]["translatedText"] == "Translated result."
    assert text not in caplog.text
    assert "Translated result." not in caplog.text


@pytest.mark.parametrize("source,target,expected", [
    ("auto", "ko", "Korean text to English"),
    ("ko", "en", "Korean text to English"),
])
async def test_legacy_states_keep_their_existing_direction(translation_service, source, target, expected):
    ws, prompts = translation_service
    state = ws_handler.ConnectionState(ws=ws, source_lang=source, target_lang=target)
    await ws_handler._process_segment(ws, "검토를 완료했습니다.", "speaker1", "ko", state, "now")
    assert expected in prompts[0]


@pytest.mark.parametrize("provider,expected_source", [
    ("whisper", "ko"), ("qwen3-asr", "auto"),
])
def test_recording_start_passes_independent_settings_to_the_real_pipeline(
    monkeypatch, provider, expected_source,
):
    observed = []

    async def authenticate(ws):
        return "user", ""

    async def flush(state, ws, connection_id):
        observed.append((state.source_lang, getattr(state, "translation_target", None)))

    monkeypatch.setattr(ws_handler, "_authenticate", authenticate)
    monkeypatch.setattr(stt.config, "WHISPER_ENDPOINT", "test-whisper")
    monkeypatch.setattr(stt.config, "QWEN_ASR_ENDPOINT", "test-qwen")
    monkeypatch.setattr(stt.config, "QWEN_ASR_INFERENCE_COMPONENT", "")
    monkeypatch.setattr(ws_handler, "_flush_audio_buffer", flush)
    app = FastAPI()
    app.include_router(ws_handler.router)
    with TestClient(app).websocket_connect("/ws") as ws:
        ws.send_json({
            "action": "startRecording", "sttProvider": provider,
            "sourceLang": "ko", "translationTarget": "ko",
        })
        ws.send_json({"action": "stopRecording"})
        ws.send_json({"action": "ping"})
        assert ws.receive_json()["type"] == "pong"
    assert (expected_source, "ko") in observed


async def test_buffered_utterance_keeps_its_translation_target_when_settings_change(
    monkeypatch, translation_service,
):
    ws, prompts = translation_service
    state = ws_handler.ConnectionState(ws=ws, source_lang="auto")
    state.translation_target = "ko"
    state.audio_buffer.append(b"audio")
    started, release = asyncio.Event(), asyncio.Event()

    async def transcribe(*args):
        started.set()
        await release.wait()
        return stt.STTResult("검토를 완료했습니다.", "ko")

    monkeypatch.setattr(ws_handler, "transcribe_audio", transcribe)
    pending = asyncio.create_task(ws_handler._flush_audio_buffer(state, ws, "test"))
    await asyncio.wait_for(started.wait(), 1)
    state.translation_target = "en"
    release.set()
    await asyncio.wait_for(pending, 1)
    assert prompts == []
    assert final_events(ws)[0]["translatedText"] == "검토를 완료했습니다."


@pytest.mark.parametrize("selected", [None, "global.anthropic.claude-haiku-5-5"])
async def test_translation_request_uses_model_specific_options(translation_service, selected):
    """원문은 <source> 태그 안 데이터로만, 지시는 system 에. "Text: ..." 로 끝나던 예전
    프롬프트는 "Translated: ..." 접두어를 불렀다. 자막 지연을 줄이려 생각은 끈다."""
    ws, _ = translation_service
    state = ws_handler.ConnectionState(ws=ws, source_lang="ko")
    if selected:
        state.model_id = selected
    state.translation_target = "en"
    await ws_handler._process_segment(ws, "다음 주에 배포할까요?", "speaker1", "ko", state, "now")
    (req,) = ws.requests
    assert req["messages"] == [
        {"role": "user", "content": [{"text": "<source>다음 주에 배포할까요?</source>"}]}
    ]
    system = req["system"][0]["text"]
    assert "Korean text to English" in system
    assert "never answer" in system
    assert "Text:" not in req["messages"][0]["content"][0]["text"]
    assert req["modelId"] == (selected or "global.openai.gpt-6-luna")
    if selected:
        assert req["additionalModelRequestFields"] == {"thinking": {"type": "disabled"}}
    else:
        assert req["additionalModelRequestFields"] == {"reasoning": {"effort": "none"}}


async def test_default_bedrock_client_is_shared_until_shutdown():
    from app import aws_clients

    async with aws_clients.bedrock_client() as first:
        pass
    async with aws_clients.bedrock_client() as second:
        assert second is first
    await aws_clients.close_shared_bedrock()
    async with aws_clients.bedrock_client() as reopened:
        assert reopened is not first
    await aws_clients.close_shared_bedrock()


@pytest.mark.parametrize("failure", [None, "error", "empty", "slow"])
async def test_fast_translation_falls_back_to_the_selected_model(monkeypatch, failure):
    from app.config import config

    ws = SimpleNamespace(send_json=AsyncMock())
    requests = []

    async def converse_stream(**kwargs):
        requests.append(kwargs)
        fast = kwargs["modelId"] == config.FAST_TRANSLATION_MODEL_ID
        if fast and failure == "error":
            raise RuntimeError("throttled")

        async def events():
            if fast and failure == "slow":
                await asyncio.sleep(30)
            if fast and failure == "empty":
                return
            # 첫 글자가 나온 뒤에는 제한 시간을 넘겨도 끊지 않는다
            yield {"contentBlockDelta": {"delta": {"text": "fast" if fast else "chosen"}}}
            await asyncio.sleep(0.1)
            yield {"contentBlockDelta": {"delta": {"text": " reply"}}}

        return {"stream": events()}

    @asynccontextmanager
    async def bedrock():
        yield SimpleNamespace(converse_stream=converse_stream)

    monkeypatch.setattr(ws_handler, "bedrock_client", bedrock)
    monkeypatch.setattr(ws_handler, "FAST_FIRST_TOKEN_SECS", 0.05)
    await ws_handler._retranslate_segment(
        ws, "id", "확인해 볼게요", "me", "ko", "en", "global.openai.gpt-6-luna", "now", fast=True)

    assert final_events(ws)[0]["translatedText"] == ("chosen reply" if failure else "fast reply")
    assert [r["modelId"] for r in requests] == [config.FAST_TRANSLATION_MODEL_ID] + (
        ["global.openai.gpt-6-luna"] if failure else [])
    assert requests[0]["serviceTier"] == {"type": "priority"}


async def test_translation_without_the_fast_flag_uses_the_selected_model(translation_service):
    ws, _ = translation_service
    await ws_handler._retranslate_segment(
        ws, "id", "확인해 볼게요", "me", "ko", "en", "global.openai.gpt-6-luna", "now")
    assert [r["modelId"] for r in ws.requests] == ["global.openai.gpt-6-luna"]


@pytest.mark.parametrize("requested,expected", [
    ("global.anthropic.claude-haiku-5-5", "global.anthropic.claude-haiku-5-5"),
    ("global.openai.gpt-6-luna", "global.openai.gpt-6-luna"),
    ("global.anthropic.claude-opus-5-5", "default-model"),
    (["global.openai.gpt-6-luna"], "default-model"),
    (None, "default-model"),
])
def test_client_model_is_limited_to_the_settings_choices(requested, expected):
    assert ws_handler._client_model_id({"modelId": requested}, "default-model") == expected
