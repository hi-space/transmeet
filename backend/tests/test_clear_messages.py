"""대화 비우기 — message_store.clear_messages 와 WS clearMessages."""
import asyncio

import pytest

from app import importer, message_store, ws_handler


class FakeDDB:
    def __init__(self, n, unprocessed_once=0):
        self.items = [{"meetingId": {"S": "m1"}, "sk": {"S": f"t{i}#id{i}"}} for i in range(n)]
        self.batches = []
        self.updates = []
        self.unprocessed_once = unprocessed_once

    async def query(self, **kw):
        start = int(kw.get("ExclusiveStartKey", {}).get("i", 0))
        page = self.items[start:start + 30]
        resp = {"Items": page}
        if start + 30 < len(self.items):
            resp["LastEvaluatedKey"] = {"i": start + 30}
        return resp

    async def batch_write_item(self, RequestItems):
        (table, requests), = RequestItems.items()
        self.batches.append(len(requests))
        if self.unprocessed_once:
            left, self.unprocessed_once = requests[-self.unprocessed_once:], 0
            return {"UnprocessedItems": {table: left}}
        return {}

    async def update_item(self, **kw):
        self.updates.append(kw)


def test_clear_messages_deletes_in_batches_and_resets_meeting(monkeypatch):
    async def no_sleep(_):
        pass

    monkeypatch.setattr(message_store, "_sleep", no_sleep)
    ddb = FakeDDB(61, unprocessed_once=3)
    removed = asyncio.run(message_store.clear_messages(ddb, "m1", updated_at="now"))
    assert removed == 61
    assert ddb.batches == [25, 3, 25, 11]  # 첫 배치의 미처리 3건을 다시 보낸다
    update = ddb.updates[0]
    assert "messageCount = :zero" in update["UpdateExpression"]
    for field in ("summary", "brief", "briefMessageCount", "summaryGeneratedLabel"):
        assert field in update["UpdateExpression"].split("REMOVE", 1)[1]
    assert update["ConditionExpression"] == "attribute_exists(meetingId)"


def test_clear_messages_empty_meeting_only_resets():
    ddb = FakeDDB(0)
    assert asyncio.run(message_store.clear_messages(ddb, "m1", updated_at="now")) == 0
    assert ddb.batches == [] and len(ddb.updates) == 1


def test_clear_removes_archive_with_the_meeting_revision(monkeypatch):
    from unittest.mock import AsyncMock

    monkeypatch.setattr(message_store.config, "ARCHIVE_TABLE", "archive")
    ddb = FakeDDB(1)
    ddb.transact_write_items = AsyncMock()
    assert asyncio.run(message_store.clear_messages(ddb, "m1", updated_at="now")) == 1
    update, delete = ddb.transact_write_items.await_args.kwargs["TransactItems"]
    assert "messageCount = :zero" in update["Update"]["UpdateExpression"]
    assert delete["Delete"] == {"TableName": "archive", "Key": update["Update"]["Key"]}


def test_ws_clear_stops_imports_and_notifies(monkeypatch):
    sent = []

    async def safe_send(ws, payload):
        sent.append(payload)

    async def claim(state, meeting_id):
        return meeting_id if meeting_id == "mine" else None

    cleared = []

    async def fake_clear(ddb, meeting_id, *, updated_at):
        cleared.append(meeting_id)
        return 7

    class Ctx:
        async def __aenter__(self):
            return object()

        async def __aexit__(self, *a):
            return False

    monkeypatch.setattr(ws_handler, "_safe_send", safe_send)
    monkeypatch.setattr(ws_handler, "_claim_meeting", claim)
    monkeypatch.setattr(ws_handler, "dynamodb_client", lambda: Ctx())
    monkeypatch.setattr(message_store, "clear_messages", fake_clear)
    state = ws_handler.ConnectionState(ws=object(), user_id="u1")
    monkeypatch.setitem(ws_handler.active_connections, "c1", state)

    async def flow():
        await ws_handler._handle_clear_messages(state, state.ws, {"meetingId": "other"})
        assert sent[-1]["error"]
        job = importer.ImportJob("mine", "c" * 32, "a.txt", "text", "txt", "k")
        ws_handler._pending_imports["c" * 32] = ("u1", job, 0.0)
        started = asyncio.Event()

        async def long_import():
            started.set()
            await asyncio.sleep(60)

        task = asyncio.create_task(long_import())
        ws_handler._running_imports.setdefault("mine", set()).add(task)
        await started.wait()
        await ws_handler._handle_clear_messages(state, state.ws, {"meetingId": "mine"})
        assert task.cancelled()
        assert "c" * 32 not in ws_handler._pending_imports

    asyncio.run(flow())
    ws_handler._running_imports.clear()
    assert cleared == ["mine"]
    assert sent[-1] == {"type": "messages_cleared", "meetingId": "mine", "removed": 7, "stoppedImports": 1}


def test_cancelled_import_reports_and_cleans_up(monkeypatch):
    sent, deleted = [], []

    async def size(key):
        return 1

    async def read(key, limit=None):
        return b"hello"

    async def delete(keys):
        deleted.extend(keys)

    monkeypatch.setattr(importer, "_object_size", size)
    monkeypatch.setattr(importer, "_read_object", read)
    monkeypatch.setattr(importer, "delete_objects", delete)

    async def slow_translate(*a):
        await asyncio.sleep(60)

    async def send(p):
        sent.append(p)

    async def persist(*a):
        pass

    async def latest(m):
        return None

    async def flow():
        job = importer.ImportJob("m1", "d" * 32, "a.txt", "text", "txt", "k")
        task = asyncio.create_task(importer.run_import(job, send=send, translate=slow_translate,
                                                       persist=persist, latest=latest))
        while not any(p.get("phase") == "translating" for p in sent):
            await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(flow())
    assert sent[-1]["phase"] == "error" and "멈췄" in sent[-1]["message"]
    assert "k" in deleted
