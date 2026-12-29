import json
from contextlib import asynccontextmanager

import pytest

from app import notion_schedule


class Body:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def read(self):
        return b"null"


@pytest.mark.parametrize("mode,thorough", [(None, True), ("recordingStart", None)])
async def test_finished_meeting_sends_the_whole_transcript(monkeypatch, mode, thorough):
    sent = []

    class Client:
        async def invoke(self, **kw):
            sent.append(json.loads(kw["Payload"])["scheduleResolve"])
            return {"Payload": Body()}

    @asynccontextmanager
    async def client():
        yield Client()
    monkeypatch.setattr(notion_schedule, "lambda_client", client)
    monkeypatch.setattr(notion_schedule.config, "NOTION_FUNCTION", "f")
    text = "가" * 40_000
    assert await notion_schedule.resolve_schedule("m", "u", text, [], None, mode=mode) is None
    assert sent[0]["transcript"] == text and sent[0].get("thorough") is thorough and sent[0].get("mode") == mode


async def test_auto_export_reports_a_failed_start(monkeypatch):
    @asynccontextmanager
    async def client():
        raise RuntimeError("down")
        yield
    monkeypatch.setattr(notion_schedule, "lambda_client", client)
    monkeypatch.setattr(notion_schedule.config, "NOTION_FUNCTION", "f")
    assert (await notion_schedule.auto_export("m", "u"))["status"] == "failed"
    assert await notion_schedule.auto_export("m", "") is None
