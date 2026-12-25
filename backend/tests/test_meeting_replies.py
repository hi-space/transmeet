import json
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from app import meeting_replies, ws_handler


def test_keywords_and_suggestions_over_live_socket(monkeypatch):
    captured = []
    choices = [{"ko": "시간 물어보기", "en": "What time works for you?"}]

    class Bedrock:
        async def converse(self, **args):
            captured.append(args)
            return {"output": {"message": {"content": [{"text": json.dumps(choices)}]}}}

        async def converse_stream(self, **args):
            captured.append(args)
            async def events():
                for text in ["Friday", " works."]:
                    yield {"contentBlockDelta": {"delta": {"text": text}}}
            return {"stream": events()}

    @asynccontextmanager
    async def model():
        yield Bedrock()

    monkeypatch.setattr(meeting_replies, "bedrock_client", model)
    monkeypatch.setattr(ws_handler, "_authenticate", AsyncMock(return_value=("tester", "")))
    app = FastAPI()
    app.include_router(ws_handler.router)
    with TestClient(app).websocket_connect("/ws") as ws:
        req = {"action":"prepareReply", "utterance":"When can we meet?", "modelId":"global.anthropic.claude-haiku-5-5"}
        ws.send_json({**req, "messageId":"suggest", "intent":""})
        assert ws.receive_json() == {"type":"meeting_reply","messageId":"suggest","phase":"done","choices":choices}
        ws.send_json({**req, "messageId":"draft", "intent":"금요일 가능"})
        assert [ws.receive_json()["phase"] for _ in range(2)] == ["partial", "partial"]
        assert ws.receive_json()["text"] == "Friday works."
        ws.send_json({**req, "messageId":"bad","intent":["invalid"]})
        assert ws.receive_json()["phase"] == "error"
    assert all(request["modelId"] == "global.anthropic.claude-haiku-5-5" for request in captured)
    assert json.loads(captured[-1]["messages"][0]["content"][0]["text"]) == {
        "utterance": "When can we meet?", "intent": "금요일 가능"}


@pytest.mark.parametrize("source,target", [("en","ko"), ("ko","en")])
async def test_device_subtitle_persists_before_completion_without_bedrock(monkeypatch, source, target):
    trace = []
    async def send(event):
        trace.append((event["phase"], event))
    async def persist(meeting_id, message, **kwargs):
        trace.append(("saved", message))
    monkeypatch.setattr(ws_handler, "_persist_message", persist)
    monkeypatch.setattr(ws_handler, "bedrock_client", lambda: pytest.fail("Device subtitles must skip Bedrock"))
    ws = AsyncMock()
    ws.send_json.side_effect = send
    state = ws_handler.ConnectionState(ws=ws, meeting_id="m1", device_translation=True, translation_target=target)
    await ws_handler._process_segment(ws, "Source", "speaker1", source, state, "now")
    assert [name for name, _ in trace] == ["stt", "saved", "done"]
    assert all(payload["translationEngine"] == "device" for _, payload in trace)
    assert trace[1][1]["id"] == trace[-1][1]["messageId"]
    assert trace[-1][1]["translatedText"] == ""


def test_fenced_choices_and_incomplete_last_candidate():
    entry = {"ko": "시간대 묻기", "en": "What time works for you?"}
    encoded = json.dumps(entry, ensure_ascii=False)
    assert meeting_replies.parse_choices("```json\n[" + encoded + "]\n```") == [entry]
    assert meeting_replies.parse_choices("[" + encoded + ', {"ko": "미완성') == [entry]
    with pytest.raises(ValueError):
        meeting_replies.parse_choices('[{"ko": "미완성')
