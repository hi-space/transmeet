#!/usr/bin/env python3
"""Aggregate raw/<label>/<case>.json into summary.json (scores recomputed from raw text)."""
import json
from pathlib import Path
import statistics
import sys
import wave

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "backend"))
from scripts.benchmark_nemotron_streaming import score_words  # noqa: E402
from scripts.benchmark_stt import normalize_transcript, score_transcript  # noqa: E402

FRAME = 320  # 20 ms
# Standard Korean spellings accepted as recognizing the English term (Polly speaks them in Korean phonology).
HANGUL_TERMS = {
    "Kubernetes": ["쿠버네티스"], "CI/CD": ["씨아이씨디"], "Lambda": ["람다"], "cold start": ["콜드스타트"],
    "API": ["에이피아이"], "PRD": ["피알디"], "Notion": ["노션"], "DynamoDB": ["다이나모디비"],
    "GSI": ["지에스아이"], "A/B": ["에이비"], "rollout": ["롤아웃"], "SLA": ["에스엘에이"],
    "Bedrock": ["베드락", "베드록"], "Claude": ["클로드"], "Slack": ["슬랙"], "PagerDuty": ["페이저듀티"],
}


def speech_bounds(path):
    """Energy VAD per clip: first/last 20 ms frame above max(noise floor p10 + 8 dB, peak - 30 dB)."""
    with wave.open(str(path), "rb") as audio:
        pcm = np.frombuffer(audio.readframes(audio.getnframes()), dtype="<i2").astype(np.float32) / 32768
    frames = pcm[: len(pcm) // FRAME * FRAME].reshape(-1, FRAME)
    level = 20 * np.log10(np.sqrt(np.mean(frames ** 2, axis=1)) + 1e-9)
    loud = level > max(np.percentile(level, 10) + 8, level.max() - 30)
    # Require 60 ms of consecutive loud frames so clicks are not speech.
    runs = np.convolve(loud.astype(int), np.ones(3, dtype=int), mode="valid") == 3
    active = np.flatnonzero(runs)
    if len(active):
        active = np.array([active[0], active[-1] + 2])
    if not len(active):
        return None, None
    return active[0] * FRAME / 16000, (active[-1] + 1) * FRAME / 16000


def rewrites(row):
    """Caption updates that change already-shown text (not just appending)."""
    latest, changed, total = {}, 0, 0
    for event in row["events"]:
        if event.get("type") not in ("partial", "final"):
            continue
        key = (event.get("stream_id"), event.get("utterance_id"))
        text = normalize_transcript(event.get("text") or "")
        before = latest.get(key)
        if not text or text == before:
            continue
        if before:
            total += 1
            common = len(next((before[:i] for i in range(len(before), -1, -1) if text.startswith(before[:i])), ""))
            changed += common < len(before) - 1  # tolerate one trailing character settling
        latest[key] = text
    return changed, total


def first_valid_caption(row):
    """First caption whose first two normalized characters match the reference."""
    head = normalize_transcript(row["reference"])[:2]
    for event in row["events"]:
        if event.get("type") in ("partial", "final") and head and \
                normalize_transcript(event.get("text") or "").startswith(head):
            return event.get("audio_elapsed_seconds")
    return None


def median(values):
    values = [v for v in values if v is not None]
    return statistics.median(values) if values else None


def p90(values):
    values = sorted(v for v in values if v is not None)
    if not values:
        return None
    index = (len(values) - 1) * 0.9
    low, high = int(index), min(int(index) + 1, len(values) - 1)
    return values[low] + (values[high] - values[low]) * (index - low)


def main():
    cases = {path.stem: json.loads(path.read_text()) for path in (HERE / "cases").glob("*.json")}
    bounds = {}
    for name, manifest in cases.items():
        for sample in manifest["samples"]:
            source = sample.get("source_id")
            # Noise is additive, so the clean source carries the true speech timing.
            if name.startswith("noise-") and source:
                path = HERE / "cases" / f"read-{sample['language']}" / f"{source}-read.wav"
            elif name.startswith("long-"):
                # Clip loudness varies; bound the stream by its first and last component clips.
                parts = cases[f"read-{sample['language']}"]["samples"]
                first = speech_bounds(HERE / "cases" / parts[0]["audio"])[0]
                last_start = sum(part["audio_seconds"] + 0.6 for part in parts[:-1])
                bounds[(name, sample["id"])] = (first, last_start + speech_bounds(HERE / "cases" / parts[-1]["audio"])[1])
                continue
            else:
                path = HERE / "cases" / sample["audio"]
            bounds[(name, sample["id"])] = speech_bounds(path)

    summary = {}
    for report_path in sorted((HERE / "raw").glob("*/*.json")):
        label, case = report_path.parent.name, report_path.stem
        if label.startswith("smoke"):
            continue
        report = json.loads(report_path.read_text())
        rows = report["results"]
        ok = [r for r in rows if not r.get("error_count")]
        entry = {
            "provider": report["provider"], "region": report["region"], "endpoint": report["endpoint"],
            "samples": len(rows), "errors": len(rows) - len(ok),
            "error_messages": [r.get("error") for r in rows if r.get("error_count")],
            "audio_seconds": sum(r["audio_seconds"] for r in rows),
        }
        ttfv, nd_err, nd_chars = [], 0, 0
        ttfc, ttfp, lag, lag_file, intervals, startup = [], [], [], [], [], []
        changed = total = 0
        char_err = chars = word_err = words = 0
        per_clip = []
        for row in ok:
            onset, offset = bounds[(case, row["sample_id"])]
            first = row.get("first_caption_seconds")
            last_final = None
            if row.get("final_lag_seconds") is not None:
                last_final = row["final_lag_seconds"] + row["audio_seconds"]
            if onset is not None and first is not None:
                ttfc.append(first - onset)
            valid = first_valid_caption(row)
            if onset is not None and valid is not None:
                ttfv.append(valid - onset)
            if onset is not None and row.get("first_partial_seconds") is not None:
                ttfp.append(row["first_partial_seconds"] - onset)
            if offset is not None and last_final is not None:
                lag.append(last_final - offset)
            lag_file.append(row.get("final_lag_seconds"))
            intervals.extend(row.get("caption_update_intervals_seconds") or [])
            startup.append(row.get("startup_seconds"))
            c, t = rewrites(row)
            changed, total = changed + c, total + t
            scored = score_transcript(row["reference"], row["text"])
            char_err, chars = char_err + scored["errors"], chars + scored["reference_chars"]
            if not any(ch.isdigit() for ch in row["reference"]):
                nd_err, nd_chars = nd_err + scored["errors"], nd_chars + scored["reference_chars"]
            clip = {
                "id": row["sample_id"], "reference": row["reference"], "text": row["text"],
                "onset": None if onset is None else round(float(onset), 3),
                "offset": None if offset is None else round(float(offset), 3),
                "audio_seconds": round(row["audio_seconds"], 3),
                "cer": scored["cer"], "errors": scored["errors"], "chars": scored["reference_chars"],
                "first_caption_from_onset": round(first - onset, 3) if onset is not None and first is not None else None,
                "final_from_offset": round(last_final - offset, 3) if offset is not None and last_final is not None else None,
                "partials": row["partial_count"],
                "first_valid_from_onset": round(valid - onset, 3) if onset is not None and valid is not None else None,
            }
            if row["language"] == "en":
                w = score_words(row["reference"], row["text"])
                word_err, words = word_err + w["word_errors"], words + w["reference_words"]
                clip["wer"] = w["wer"]
            if "english_terms" in row:
                hyp = normalize_transcript(row["text"])
                kept = [t for t in row["english_terms"] if normalize_transcript(t) in hyp]
                clip["terms_kept"], clip["terms_total"] = len(kept), len(row["english_terms"])
                clip["terms_recognized"] = sum(
                    any(normalize_transcript(v) in hyp for v in [t, *HANGUL_TERMS[t]]) for t in row["english_terms"])
            if case == "short":
                clip["exact"] = normalize_transcript(row["text"]) == normalize_transcript(row["reference"])
            if case.startswith("nonspeech"):
                clip["hallucinated"] = bool(normalize_transcript(row["text"]))
            per_clip.append(clip)
        entry.update(
            cer=char_err / chars if chars else None, char_errors=char_err, ref_chars=chars,
            wer=word_err / words if words else None, word_errors=word_err, ref_words=words,
            first_caption_from_onset_median=median(ttfc), first_caption_from_onset_p90=p90(ttfc),
            first_partial_from_onset_median=median(ttfp),
            first_valid_from_onset_median=median(ttfv), first_valid_from_onset_p90=p90(ttfv),
            cer_no_digits=nd_err / nd_chars if nd_chars else None, no_digit_chars=nd_chars,
            final_from_speech_end_median=median(lag), final_from_speech_end_p90=p90(lag),
            final_from_file_end_median=median(lag_file),
            update_interval_median=median(intervals), update_interval_p90=p90(intervals),
            startup_median=median(startup), rewrite_ratio=changed / total if total else None,
            rewrites=changed, caption_updates=total, clips=per_clip,
        )
        if case == "codeswitch-ko":
            entry["terms_kept"] = sum(c["terms_kept"] for c in per_clip)
            entry["terms_total"] = sum(c["terms_total"] for c in per_clip)
            entry["terms_recognized"] = sum(c["terms_recognized"] for c in per_clip)
        if case == "short":
            entry["exact"] = sum(c["exact"] for c in per_clip)
        if case.startswith("nonspeech"):
            entry["hallucinated"] = sum(c["hallucinated"] for c in per_clip)
        summary.setdefault(label, {})[case] = entry
    (HERE / "summary.json").write_text(json.dumps(summary, indent=1, ensure_ascii=False) + "\n")
    for label, by_case in summary.items():
        for case, e in by_case.items():
            print(f"{label:16} {case:14} err={e['errors']} cer={e['cer'] and round(e['cer']*100,2)} "
                  f"wer={e['wer'] and round(e['wer']*100,2)} ttfc={e['first_caption_from_onset_median']} "
                  f"lag={e['final_from_speech_end_median']} rw={e['rewrite_ratio']}")


if __name__ == "__main__":
    main()
