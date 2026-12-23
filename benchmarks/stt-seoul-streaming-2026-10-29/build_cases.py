#!/usr/bin/env python3
"""Build the 2026-10-29 streaming STT case manifests (deterministic, seed 20261029).

Real human speech comes from the 2026-10-28 FLEURS manifests; derived cases change one
condition (noise, tempo, telephone band, concatenation). Code-switching and short
replies use Amazon Polly; non-speech cases contain no words and score hallucinations.
"""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import wave

import boto3
import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FLEURS = ROOT / "benchmarks/stt-ko-en-2026-10-28"
SHORT = ROOT / "benchmarks/whisper-streaming-2026-10-28"
OUT = HERE / "cases"
RATE = 16000
RNG = np.random.default_rng(20261029)

CODE_SWITCH = [
    ("이번 스프린트에서는 Kubernetes 클러스터 버전을 올리고 CI/CD 파이프라인을 정리할 예정입니다.",
     ["Kubernetes", "CI/CD"]),
    ("Lambda 함수의 cold start 때문에 API 응답 시간이 2초 넘게 걸렸어요.", ["Lambda", "cold start", "API"]),
    ("다음 주 화요일까지 PRD 초안을 Notion에 올려 주시면 리뷰하겠습니다.", ["PRD", "Notion"]),
    ("DynamoDB 테이블에 GSI를 추가해서 쿼리 비용을 줄였습니다.", ["DynamoDB", "GSI"]),
    ("이 기능은 A/B 테스트 결과를 보고 rollout 여부를 결정하죠.", ["A/B", "rollout"]),
    ("고객사 미팅에서 SLA는 99.9퍼센트로 합의했습니다.", ["SLA"]),
    ("Bedrock에서 Claude 모델로 요약을 만들고 Slack으로 공유합니다.", ["Bedrock", "Claude", "Slack"]),
    ("온콜 담당자는 PagerDuty 알림을 받으면 15분 안에 확인해야 해요.", ["PagerDuty"]),
]
CS_VOICES = [("Seoyeon", "neural"), ("Jihye", "neural"), ("Hyunduk", "generative")]


def read_wav(path):
    with wave.open(str(path), "rb") as audio:
        assert (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) == (1, 2, RATE), path
        return np.frombuffer(audio.readframes(audio.getnframes()), dtype="<i2").astype(np.float32) / 32768


def write_wav(path, samples):
    path.parent.mkdir(parents=True, exist_ok=True)
    pcm = (np.clip(samples, -1, 1 - 1 / 32768) * 32768).astype("<i2").tobytes()
    target = io.BytesIO()
    with wave.open(target, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(RATE)
        audio.writeframes(pcm)
    path.write_bytes(target.getvalue())
    return hashlib.sha256(target.getvalue()).hexdigest(), len(pcm) / 2 / RATE


def rms(samples):
    return float(np.sqrt(np.mean(np.square(samples)))) or 1e-9


def pink(length):
    # Voss-style 1/f approximation via FFT shaping; deterministic from RNG.
    spectrum = np.fft.rfft(RNG.standard_normal(length))
    spectrum /= np.sqrt(np.maximum(np.arange(len(spectrum)), 1))
    noise = np.fft.irfft(spectrum, n=length)
    return noise / rms(noise)


def babble(pool, length, voices=4):
    mix = np.zeros(length, dtype=np.float32)
    for index in RNG.choice(len(pool), size=voices, replace=False):
        source = pool[index][::-1]  # Reversed speech: speech spectrum, no recognizable words.
        source = np.tile(source, length // len(source) + 1)
        start = int(RNG.integers(0, len(source) - length + 1))
        mix += source[start:start + length] / rms(source)
    return mix / rms(mix)


def ffmpeg(samples, filters):
    raw = (np.clip(samples, -1, 1 - 1 / 32768) * 32768).astype("<i2").tobytes()
    result = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "s16le", "-ar", str(RATE), "-ac", "1", "-i", "pipe:0",
         *filters, "-f", "s16le", "-ar", str(RATE), "-ac", "1", "pipe:1"],
        input=raw, capture_output=True, check=True,
    )
    return np.frombuffer(result.stdout, dtype="<i2").astype(np.float32) / 32768


def telephone(samples):
    # 8 kHz G.711 mu-law round trip with 300-3400 Hz band, then back to 16 kHz.
    raw = (np.clip(samples, -1, 1 - 1 / 32768) * 32768).astype("<i2").tobytes()
    mulaw = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "s16le", "-ar", str(RATE), "-ac", "1", "-i", "pipe:0",
         "-af", "highpass=f=300,lowpass=f=3400", "-ar", "8000", "-acodec", "pcm_mulaw", "-f", "mulaw", "pipe:1"],
        input=raw, capture_output=True, check=True,
    ).stdout
    back = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "mulaw", "-ar", "8000", "-ac", "1", "-i", "pipe:0",
         "-ar", str(RATE), "-f", "s16le", "pipe:1"],
        input=mulaw, capture_output=True, check=True,
    ).stdout
    return np.frombuffer(back, dtype="<i2").astype(np.float32) / 32768


def polly(text, voice, engine, language):
    client = boto3.client("polly", region_name="ap-northeast-2")
    response = client.synthesize_speech(
        Text=text, VoiceId=voice, Engine=engine, OutputFormat="pcm", SampleRate=str(RATE),
        LanguageCode=language,
    )
    return np.frombuffer(response["AudioStream"].read(), dtype="<i2").astype(np.float32) / 32768


def silence(seconds):
    return np.zeros(int(seconds * RATE), dtype=np.float32)


def save_case(name, description, samples, **extra):
    manifest = {"case": name, "description": description, **extra, "samples": []}
    for sample, audio in samples:
        relative = f"{name}/{sample['id']}.wav"
        digest, seconds = write_wav(OUT / relative, audio)
        manifest["samples"].append({**sample, "audio": relative, "audio_seconds": seconds, "sha256": digest})
    (OUT / f"{name}.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    print(name, len(samples), round(sum(s["audio_seconds"] for s in manifest["samples"]), 1), "s")


def main():
    fleurs = {}
    for language in ("ko", "en"):
        manifest = json.loads((FLEURS / f"manifest-{language}.json").read_text())
        fleurs[language] = [(s, read_wav(FLEURS / s["audio"])) for s in manifest["samples"]]
    pool = [audio for language in ("ko", "en") for _, audio in fleurs[language]]

    def base(sample, suffix):
        return {"id": f"{sample['id']}-{suffix}", "source_id": sample["id"], "language": sample["language"],
                "reference": sample["reference"]}

    for language in ("ko", "en"):
        save_case(f"read-{language}", "FLEURS 낭독 원본 10개 (실제 사람 음성)",
                  [(base(s, "read"), a) for s, a in fleurs[language]], source="google/fleurs test rows 0-9")
        noisy = []
        for s, a in fleurs[language]:
            noise = 0.7 * babble(pool, len(a)) + 0.3 * pink(len(a))
            noise *= rms(a) / rms(noise) / (10 ** (10 / 20))
            noisy.append((base(s, "snr10"), a + noise))
        save_case(f"noise-{language}", "FLEURS + 역재생 babble 70%·핑크 노이즈 30%, SNR 10 dB", noisy, snr_db=10)
        gap = silence(0.6)
        joined = np.concatenate([part for _, a in fleurs[language] for part in (a, gap)])
        save_case(f"long-{language}", "FLEURS 10개를 0.6초 간격으로 이어 붙인 단일 연속 스트림",
                  [({"id": f"fleurs-{language}-long", "language": language,
                     "reference": " ".join(s["reference"] for s, _ in fleurs[language])}, joined)])
        save_case(f"fast-{language}", "FLEURS 0-4행을 1.25배속(피치 유지, ffmpeg atempo)",
                  [(base(s, "x125"), ffmpeg(a, ["-af", "atempo=1.25"])) for s, a in fleurs[language][:5]],
                  tempo=1.25)
        save_case(f"phone-{language}", "FLEURS 0-4행을 8 kHz G.711 μ-law 전화 대역(300-3400 Hz)으로 왕복",
                  [(base(s, "g711"), telephone(a)) for s, a in fleurs[language][:5]])

    switch = []
    for index, (text, terms) in enumerate(CODE_SWITCH):
        voice, engine = CS_VOICES[index % len(CS_VOICES)]
        speech = polly(text, voice, engine, "ko-KR")
        switch.append(({"id": f"codeswitch-{index:02d}", "language": "ko", "reference": text,
                        "english_terms": terms, "voice": f"{voice}/{engine}"},
                       np.concatenate([silence(0.3), speech, silence(1.0)])))
    save_case("codeswitch-ko", "한국어 문장 속 영어 기술 용어 (Amazon Polly 한국어 음성 3종)", switch,
              source="Amazon Polly ko-KR")

    short = json.loads((SHORT / "manifest-short-speech.json").read_text())
    save_case("short", "짧은 응답 '네/감사합니다/yes/thanks' 정상·작은 소리(gain 0.03)",
              [({"id": s["id"], "language": s["language"], "reference": s["reference"], "gain": s["gain"]},
                read_wav(SHORT / s["audio"])) for s in short["samples"]], source="Amazon Polly (2026-10-28)")

    nonspeech = [
        ("digital-silence", silence(10)),
        ("room-tone", pink(10 * RATE) * 10 ** (-50 / 20)),
        ("reversed-babble", babble(pool, 10 * RATE) * 10 ** (-30 / 20)),
    ]
    for language in ("ko", "en"):
        save_case(f"nonspeech-{language}", "말소리가 없는 10초 (무음 / -50 dBFS 룸톤 / -30 dBFS 역재생 babble). 출력 = 환각",
                  [({"id": f"{name}-{language}", "language": language, "reference": ""}, audio)
                   for name, audio in nonspeech])


if __name__ == "__main__":
    main()
