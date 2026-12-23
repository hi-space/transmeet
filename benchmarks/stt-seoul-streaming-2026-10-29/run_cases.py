#!/usr/bin/env python3
"""Run every case manifest against one provider configuration in real time.

Reuses the backend harness (measure_clip pacing 160 ms frames at capture speed, the same
adapters the app uses, and caption_metrics). Unlike prepare_samples this accepts empty
references so non-speech clips can count hallucinated output.
"""
import argparse
import asyncio
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parents[1] / "backend"
sys.path.insert(0, str(BACKEND))
os.environ.setdefault("NEMOTRON_STREAM_PYTHON", "/tmp/transmeet-nemotron-sdk-venv/bin/python")

from app.nemotron_stream import NemotronStream, QwenStream, WhisperStream  # noqa: E402
from scripts.benchmark_nemotron_streaming import measure_clip  # noqa: E402
from scripts.benchmark_stt import read_pcm  # noqa: E402
from scripts.benchmark_stt_realtime import TranscribeStream, caption_metrics  # noqa: E402

ADAPTERS = {
    # provider: (adapter, model chunk ms used by the app)
    "transcribe": (TranscribeStream, None),
    "whisper": (WhisperStream, 1000),
    "qwen3-asr": (QwenStream, 1000),
    "nemotron": (NemotronStream, 560),
}


def load_case(name):
    path = HERE / "cases" / f"{name}.json"
    manifest = json.loads(path.read_text())
    prepared = []
    for sample in manifest["samples"]:
        audio = (path.parent / sample["audio"]).read_bytes()
        if hashlib.sha256(audio).hexdigest() != sample["sha256"]:
            raise ValueError(f"{sample['id']}: SHA-256 mismatch")
        prepared.append((sample, read_pcm(audio)))
    return manifest, prepared


async def run(args):
    adapter, chunk_ms = ADAPTERS[args.provider]
    endpoint = args.endpoint or f"transcribestreaming.{args.region}.amazonaws.com"
    out = HERE / "raw" / args.label
    out.mkdir(parents=True, exist_ok=True)
    for case in args.cases.split(","):
        manifest, prepared = load_case(case)
        report = {
            "label": args.label, "provider": args.provider, "region": args.region,
            "endpoint": endpoint, "model_chunk_ms": chunk_ms, "case": case,
            "case_description": manifest["description"],
            "started_at": datetime.now(timezone.utc).isoformat(), "results": [],
        }
        for sample, pcm in prepared:
            row = await measure_clip(
                sample, pcm, endpoint=endpoint, region=args.region, chunk_ms=chunk_ms,
                auto=False, ready_timeout=45, close_timeout=60, stream_factory=adapter,
            )
            row.update(caption_metrics(row))
            row.update(sha256=sample["sha256"], **{
                key: sample[key] for key in ("english_terms", "voice", "gain", "source_id") if key in sample
            })
            report["results"].append(row)
            outcome = row.get("error") or f"{row.get('cer')}"
            print(f"{args.label} {case} {sample['id']}: {outcome} | {row['text'][:60]}", flush=True)
        report["finished_at"] = datetime.now(timezone.utc).isoformat()
        (out / f"{case}.json").write_text(json.dumps(report, indent=1, ensure_ascii=False) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--label", required=True)
    parser.add_argument("--provider", choices=tuple(ADAPTERS), required=True)
    parser.add_argument("--region", required=True)
    parser.add_argument("--endpoint")
    parser.add_argument("--cases", required=True)
    asyncio.run(run(parser.parse_args()))


if __name__ == "__main__":
    main()
