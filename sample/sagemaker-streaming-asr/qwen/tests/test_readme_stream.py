"""Exercise the README example with real SDK events and a simulated endpoint."""
import asyncio
from contextlib import contextmanager
import json
from pathlib import Path
import sys
import types
import wave

import pytest
from aws_sdk_sagemaker_runtime_http2.models import (
    ResponsePayloadPart,
    ResponseStreamEventPayloadPart,
)


@pytest.fixture
def example():
    readme = Path(__file__).resolve().parents[1] / "README.md"
    source = readme.read_text(encoding="utf-8")
    source = source.split("```python\n# streaming-example\n", 1)[1].split("\n```", 1)[0]
    module = types.ModuleType("readme_example")
    exec(compile(source, str(readme), "exec"), module.__dict__)
    return module


def write_wav(path, pcm, *, channels=1, sample_width=2, rate=16000):
    with wave.open(str(path), "wb") as audio:
        audio.setnchannels(channels)
        audio.setsampwidth(sample_width)
        audio.setframerate(rate)
        audio.writeframes(pcm)


def test_wav_reads_exact_pcm_without_header(example, tmp_path):
    path = tmp_path / "input.wav"
    pcm = b"\x12\x34" * 257
    write_wav(path, pcm)
    assert example.read_pcm(path) == pcm


@pytest.mark.parametrize("settings", [
    {"channels": 2}, {"sample_width": 1}, {"rate": 48000},
])
def test_invalid_wav_is_rejected_before_opening_connection(example, tmp_path, settings):
    path = tmp_path / "invalid.wav"
    write_wav(path, b"\0" * 640, **settings)
    with pytest.raises(ValueError):
        example.read_pcm(path)


def test_empty_wav_is_rejected(example, tmp_path):
    path = tmp_path / "empty.wav"
    write_wav(path, b"")
    with pytest.raises(ValueError):
        example.read_pcm(path)


class Endpoint:
    """Emulate the documented SDK boundary, including fragmented Korean JSON."""
    def __init__(self, *, fail=False, early_eof=False, ready=True):
        self.input_stream = self
        self.audio = bytearray()
        self.controls = []
        self.events = asyncio.Queue()
        self.fail = fail
        self.early_eof = early_eof
        self.ready = ready
        self.ended_delivered = False
        self.input_closed_after_end = False

    async def emit(self, message, *, fragmented=False):
        raw = json.dumps(message, ensure_ascii=False).encode()
        parts = [raw]
        if fragmented:
            cut = raw.index("회".encode()) + 1
            parts = [raw[:cut], raw[cut:]]
        for index, part in enumerate(parts):
            self.events.put_nowait(ResponseStreamEventPayloadPart(ResponsePayloadPart(
                bytes_=part,
                data_type="UTF8",
                completion_state="COMPLETE" if index == len(parts) - 1 else "PARTIAL",
            )))

    async def send(self, event):
        part = event.value
        assert part.completion_state == "COMPLETE"
        if part.data_type == "BINARY":
            self.audio.extend(part.bytes_)
            if self.fail:
                await self.emit({"type": "error", "message": "model failed"})
            else:
                await self.emit({
                    "type": "partial", "utterance_id": 1,
                    "text": "회의", "language": "ko-KR",
                }, fragmented=True)
            return
        control = json.loads(part.bytes_)
        self.controls.append(control)
        if control["type"] == "start":
            if self.ready:
                await self.emit({"type": "ready"})
            else:
                await self.emit({"type": "error", "message": "model unavailable"})
        elif control["type"] == "end":
            if self.early_eof:
                self.events.put_nowait(None)
            else:
                await self.emit({
                    "type": "final", "utterance_id": 1,
                    "text": "회의를 시작합니다.", "language": "ko-KR",
                }, fragmented=True)
                await self.emit({"type": "ended"})

    async def await_output(self):
        async def responses():
            while True:
                event = await self.events.get()
                if event is None:
                    return
                if event.value.completion_state == "COMPLETE":
                    try:
                        message = json.loads(event.value.bytes_)
                    except (ValueError, UnicodeError):
                        message = {}
                    if message.get("type") == "ended":
                        self.ended_delivered = True
                yield event
        return None, responses()

    async def close(self):
        self.input_closed_after_end = self.ended_delivered


@pytest.mark.asyncio
async def test_short_tail_fragmented_text_and_final_flush(example, capsys):
    endpoint = Endpoint()
    pcm = b"\x12\x34" * 2721  # One 160 ms frame and a short final frame.
    await asyncio.wait_for(example.exchange(endpoint, pcm, "ko-KR", 1000), 2)
    assert bytes(endpoint.audio) == pcm
    assert endpoint.controls == [
        {"type": "start", "language": "ko-KR", "sample_rate": 16000, "chunk_ms": 1000},
        {"type": "end"},
    ]
    assert endpoint.input_closed_after_end
    output = capsys.readouterr().out
    assert "회의를 시작합니다." in output
    assert "partial" in output and "final" in output
    assert "\ufffd" not in output


@pytest.mark.asyncio
@pytest.mark.parametrize("options, message", [
    ({"fail": True}, "model failed"),
    ({"early_eof": True}, "before ended"),
    ({"ready": False}, "model unavailable"),
])
async def test_endpoint_errors_do_not_hang_or_look_successful(example, options, message):
    endpoint = Endpoint(**options)
    with pytest.raises(ExceptionGroup) as error:
        await asyncio.wait_for(example.exchange(endpoint, b"\0" * 32, "auto", 560), 2)
    assert any(message in str(item) for item in error.value.exceptions)


def test_entry_validates_audio_before_provisioning(example, monkeypatch, tmp_path):
    path = tmp_path / "bad.wav"
    write_wav(path, b"\0" * 100, rate=48000)
    monkeypatch.setenv("AUDIO_FILE", str(path))
    monkeypatch.setenv("ON_DEMAND", "true")
    events = []

    def factory(*args, **kwargs):
        events.append("provision")
        pytest.fail("Invalid audio must be rejected before AWS provisioning")

    monkeypatch.setitem(sys.modules, "endpoint_lifecycle", types.SimpleNamespace(
        EndpointLifecycle=types.SimpleNamespace(from_file=factory),
    ))
    with pytest.raises(ValueError):
        example.run()
    assert events == []


@pytest.mark.parametrize("fail", [False, True])
def test_entry_provisions_before_streaming_and_releases_afterwards(example, monkeypatch, tmp_path, fail):
    path = tmp_path / "valid.wav"
    pcm = b"\x12\x34" * 16
    write_wav(path, pcm)
    monkeypatch.setenv("AUDIO_FILE", str(path))
    monkeypatch.setenv("ON_DEMAND", "true")
    monkeypatch.setenv("AWS_REGION", "us-east-1")
    monkeypatch.setenv("ENDPOINT", "sample-qwen-streaming")
    events = []

    @contextmanager
    def session():
        events.append("ready")
        try:
            yield "sample-qwen-streaming"
        finally:
            events.append("released")

    def factory(path, region, **kwargs):
        assert region == "us-east-1"
        assert kwargs["expected_endpoint"] == "sample-qwen-streaming"
        return types.SimpleNamespace(session=session)

    async def main(audio):
        assert audio == pcm
        assert events == ["ready"]
        events.append("streamed")
        if fail:
            raise RuntimeError("stream failed")

    monkeypatch.setitem(sys.modules, "endpoint_lifecycle", types.SimpleNamespace(
        EndpointLifecycle=types.SimpleNamespace(from_file=factory),
    ))
    monkeypatch.setattr(example, "main", main)
    if fail:
        with pytest.raises(RuntimeError, match="stream failed"):
            example.run()
    else:
        example.run()
    assert events == ["ready", "streamed", "released"]
