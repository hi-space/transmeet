#!/usr/bin/env python3
"""Render report.html (chart-first) from summary.json, raw/ events and network-rtt.json."""
import html
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "backend"))
from scripts.benchmark_stt import normalize_transcript  # noqa: E402

S = json.loads((HERE / "summary.json").read_text())
RTT = json.loads((HERE / "network-rtt.json").read_text())["hosts"]

MAIN = ["transcribe-seoul", "whisper-seoul", "qwen-g5x-seoul", "nemotron-seoul"]
NAME = {"transcribe-seoul": "Transcribe", "whisper-seoul": "Whisper", "qwen-g5x-seoul": "Qwen3-ASR",
        "nemotron-seoul": "Nemotron"}
SLOT = {p: i + 1 for i, p in enumerate(MAIN)}
KO_CASES = [("read-ko", "낭독"), ("noise-ko", "잡음 SNR 10dB"), ("fast-ko", "1.25배속"),
            ("phone-ko", "전화 대역"), ("long-ko", "2분 연속")]
EN_CASES = [("read-en", "낭독"), ("noise-en", "잡음 SNR 10dB"), ("fast-en", "1.25배속"),
            ("phone-en", "전화 대역"), ("long-en", "1.6분 연속")]
EN_SHORT = [("read-en", "낭독 (en)"), ("noise-en", "잡음 (en)"), ("fast-en", "배속 (en)"),
            ("phone-en", "전화 (en)"), ("long-en", "연속 (en)")]
CASE_NAME = {"read-ko": "한국어 낭독", "read-en": "영어 낭독", "noise-ko": "한국어 잡음", "noise-en": "영어 잡음",
             "fast-ko": "한국어 1.25배속", "fast-en": "영어 1.25배속", "phone-ko": "한국어 전화 대역",
             "phone-en": "영어 전화 대역", "long-ko": "한국어 2분 연속", "long-en": "영어 1.6분 연속",
             "codeswitch-ko": "한영 혼용", "short": "짧은 응답", "nonspeech-ko": "무음·소음 (ko 모드)",
             "nonspeech-en": "무음·소음 (en 모드)"}
TIMELINE_CASES = ["read-ko", "read-en", "long-ko", "long-en", "noise-ko", "phone-en", "codeswitch-ko",
                  "nonspeech-ko", "nonspeech-en"]


def e(label, case):
    return S[label][case]


def pct(v, digits=2):
    return "–" if v is None else f"{v * 100:.{digits}f}%"


def sec(v, digits=2):
    return "–" if v is None else f"{v:.{digits}f}초"


def esc(text):
    return html.escape(text or "")


def metric(case):
    return "cer" if case.endswith("-ko") else "wer"


# ---------- data for charts ----------

def caption_steps(row):
    """Displayed caption over time: committed finals plus each utterance's latest partial."""
    order, texts, finalized, steps = [], {}, set(), []
    for event in row["events"]:
        kind, at = event.get("type"), event.get("audio_elapsed_seconds")
        if kind not in ("partial", "final") or at is None:
            continue
        key = f'{event.get("stream_id")}-{event.get("utterance_id")}'
        text = (event.get("text") or "").strip()
        if key in finalized or (kind == "partial" and not text):
            continue
        if kind == "final":
            finalized.add(key)
        if key not in texts:
            order.append(key)
        if texts.get(key) == text and kind != "final":
            continue
        texts[key] = text
        shown = " ".join(texts[k] for k in order if texts[k])
        steps.append([round(at, 3), len(normalize_transcript(shown)), shown[-80:], int(kind == "final")])
    return steps


def timeline_data():
    out = {}
    for case in TIMELINE_CASES:
        reports = {p: json.loads((HERE / "raw" / p / f"{case}.json").read_text()) for p in MAIN}
        clips = {c["id"]: c for c in e(MAIN[0], case)["clips"]}
        rows = {p: {r["sample_id"]: r for r in reports[p]["results"]} for p in MAIN}
        items = []
        for index, cid in enumerate(r["sample_id"] for r in reports[MAIN[0]]["results"]):
            first = rows[MAIN[0]][cid]
            clip = clips.get(cid, {})
            ref = first["reference"]
            label = (ref[:34] + "…") if len(ref) > 34 else (ref or cid)
            items.append({
                "label": f"{index + 1}. {label} ({first['audio_seconds']:.1f}초)",
                "duration": first["audio_seconds"], "onset": clip.get("onset"), "offset": clip.get("offset"),
                "refLen": len(normalize_transcript(ref)), "reference": ref,
                "providers": [{
                    "name": NAME[p], "slot": SLOT[p],
                    "error": rows[p][cid].get("error"),
                    "steps": [] if rows[p][cid].get("error") else caption_steps(rows[p][cid]),
                } for p in MAIN],
            })
        out[case] = {"name": CASE_NAME[case], "clips": items}
    return out


def strip_data(case):
    rows = []
    for p in MAIN:
        clips = e(p, case)["clips"]
        rows.append({
            "name": NAME[p], "slot": SLOT[p],
            "valid": [[c["first_valid_from_onset"], c["id"]] for c in clips if c.get("first_valid_from_onset") is not None],
            "final": [[c["final_from_offset"], c["id"]] for c in clips if c.get("final_from_offset") is not None],
            "validMed": e(p, case)["first_valid_from_onset_median"],
            "finalMed": e(p, case)["final_from_speech_end_median"],
        })
    return rows


def groups(cases, key, scale=1):
    return [{"label": name, "values": [None if e(p, c)[key] is None else e(p, c)[key] * scale for p in MAIN]}
            for c, name in cases]


def chart_data():
    providers = [{"name": NAME[p], "slot": SLOT[p]} for p in MAIN]

    def ctl(a, b, case):
        return {"err": [S[a][case][metric(case)] * 100, S[b][case][metric(case)] * 100],
                "lat": [[S[x][case][k] for x in (a, b)] for k in
                        ("startup_median", "first_valid_from_onset_median", "final_from_speech_end_median")]}
    return {
        "providers": providers,
        "accKo": groups(KO_CASES, "cer", 100), "accEn": groups(EN_CASES, "wer", 100),
        "accKoNd": groups([c for c in KO_CASES if c[0] != "long-ko"], "cer_no_digits", 100),
        "latValid": groups(KO_CASES + EN_SHORT, "first_valid_from_onset_median"),
        "latFinal": groups(KO_CASES + EN_SHORT, "final_from_speech_end_median"),
        "strip": {"ko": strip_data("read-ko"), "en": strip_data("read-en")},
        "rewrite": groups([("read-ko", "한국어 낭독"), ("read-en", "영어 낭독"), ("noise-ko", "한국어 잡음"),
                           ("long-ko", "한국어 연속")], "rewrite_ratio", 100),
        "interval": groups([("read-ko", "한국어 낭독"), ("read-en", "영어 낭독")], "update_interval_median"),
        "robust": [
            {"label": "한영 혼용 용어 인식 (/16)", "max": 16,
             "values": [e(p, "codeswitch-ko")["terms_recognized"] for p in MAIN]},
            {"label": "짧은 응답 정확 일치 (/8)", "max": 8, "values": [e(p, "short")["exact"] for p in MAIN]},
            {"label": "무음·소음 환각 (/6) · 낮을수록 좋음", "max": 6,
             "values": [e(p, "nonspeech-ko")["hallucinated"] + e(p, "nonspeech-en")["hallucinated"] for p in MAIN]},
        ],
        "controls": [
            {"title": "Whisper · 미국 동부 vs 서울 (같은 모델·같은 GPU)", "slot": 2, "a": "us-east-1", "b": "서울",
             "ko": ctl("whisper-us", "whisper-seoul", "read-ko"), "en": ctl("whisper-us", "whisper-seoul", "read-en")},
            {"title": "Transcribe · 미국 동부 vs 서울", "slot": 1, "a": "us-east-1", "b": "서울",
             "ko": ctl("transcribe-us", "transcribe-seoul", "read-ko"),
             "en": ctl("transcribe-us", "transcribe-seoul", "read-en")},
            {"title": "Qwen3-ASR · L4 (g6.xlarge) vs A10G (g5.xlarge)", "slot": 3, "a": "L4 · g6.xlarge",
             "b": "A10G · g5.xlarge",
             "ko": ctl("qwen-g6x-seoul", "qwen-g5x-seoul", "read-ko"),
             "en": ctl("qwen-g6x-seoul", "qwen-g5x-seoul", "read-en")},
        ],
        "rtt": [{"label": v["name"], "value": v["tcp_rtt_ms_median"]} for v in RTT.values()],
        "timeline": timeline_data(),
    }


# ---------- tables (table views and transcripts) ----------

def provider_head():
    return "".join(f'<th class="num"><span class="sw s{SLOT[p]}"></span>{NAME[p]}</th>' for p in MAIN)


def value_table(rows):
    body = "".join(f"<tr><th>{label}</th>{''.join(f'<td class=num>{cell}</td>' for cell in cells)}</tr>"
                   for label, cells in rows)
    return (f'<details class="tv"><summary>표로 보기</summary><table><thead><tr><th></th>{provider_head()}</tr>'
            f'</thead><tbody>{body}</tbody></table></details>')


def text_table(case):
    clips = {p: {c["id"]: c for c in e(p, case)["clips"]} for p in MAIN}
    ids = [r["sample_id"] for r in json.loads((HERE / "raw" / MAIN[0] / f"{case}.json").read_text())["results"]]
    rows = []
    for cid in ids:
        ref = clips[MAIN[0]].get(cid, {}).get("reference", "")
        cells = []
        for p in MAIN:
            c = clips[p].get(cid)
            if c is None:
                cells.append('<td class="err">실행 오류</td>')
                continue
            score = ""
            if c.get("cer") is not None:
                score = f'<small>{"WER " + pct(c["wer"], 1) if c.get("wer") is not None else "CER " + pct(c["cer"], 1)}</small>'
            cls = ' class="halluc"' if c.get("hallucinated") else ""
            cells.append(f"<td{cls}>{esc(c['text']) or '<i>(출력 없음)</i>'}{score}</td>")
        rows.append(f'<tr><th>{esc(ref) or "<i>(말소리 없음)</i>"}<small>{esc(cid)}</small></th>{"".join(cells)}</tr>')
    return (f'<div class="scroll"><table class="texts"><thead><tr><th>정답</th>{provider_head()}</tr></thead>'
            f'<tbody>{"".join(rows)}</tbody></table></div>')


# ---------- page ----------

def build():
    T, W, Q, N = MAIN
    ko, en = "read-ko", "read-en"
    cs = {p: e(p, "codeswitch-ko") for p in MAIN}
    n_clips = sum(c["samples"] for c in S[T].values())
    acc_rows = [(f"{CASE_NAME[c]} CER", [pct(e(p, c)["cer"]) for p in MAIN]) for c, _ in KO_CASES] + \
               [(f"{CASE_NAME[c]} 숫자 없는 문장 CER", [pct(e(p, c)["cer_no_digits"]) for p in MAIN]) for c, _ in KO_CASES[:-1]] + \
               [(f"{CASE_NAME[c]} WER", [pct(e(p, c)["wer"]) for p in MAIN]) for c, _ in EN_CASES]
    lat_rows = [(f"{CASE_NAME[c]} · {k}", [f'{sec(e(p, c)[m])} <small>P90 {sec(e(p, c)[m90])}</small>' for p in MAIN])
                for c, _ in KO_CASES + EN_CASES
                for k, m, m90 in (("첫 유효 자막", "first_valid_from_onset_median", "first_valid_from_onset_p90"),
                                  ("최종 확정", "final_from_speech_end_median", "final_from_speech_end_p90"))]
    stream_rows = [(f"{CASE_NAME[c]} · 덮어쓰기", [pct(e(p, c)["rewrite_ratio"], 0) for p in MAIN])
                   for c in (ko, en, "noise-ko", "long-ko")] + \
                  [(f"{CASE_NAME[c]} · 갱신 간격", [sec(e(p, c)["update_interval_median"]) for p in MAIN]) for c in (ko, en)] + \
                  [(f"{CASE_NAME[c]} · 첫 자막(정답 무관)", [sec(e(p, c)["first_caption_from_onset_median"]) for p in MAIN])
                   for c in (ko, en)]
    robust_rows = [("한영 혼용 용어 인식", [f'{cs[p]["terms_recognized"]}/16 <small>영문 그대로 {cs[p]["terms_kept"]}</small>'
                                    for p in MAIN]),
                   ("짧은 응답 정확 일치", [f'{e(p, "short")["exact"]}/8' for p in MAIN]),
                   ("무음·소음 환각", [f'{e(p, "nonspeech-ko")["hallucinated"] + e(p, "nonspeech-en")["hallucinated"]}/6'
                                 for p in MAIN]),
                   ("한영 혼용 CER", [pct(cs[p]["cer"]) for p in MAIN])]
    legend = "".join(f'<span><span class="sw s{SLOT[p]}"></span>{NAME[p]}</span>' for p in MAIN)
    line_legend = "".join(f'<span><span class="ln s{SLOT[p]}"></span>{NAME[p]}</span>' for p in MAIN)

    body = f"""
<header>
<p class="eyebrow">TransMeet · STT 스트리밍 비교 · 2026-10-29</p>
<h1>실시간 STT 4종 비교 — 서울 리전 동등 조건</h1>
<p class="lede">Amazon Transcribe, Whisper large-v3-turbo, Qwen3-ASR-1.7B, Nemotron 3.5 ASR 0.6B에 같은 오디오를 <b>실시간 속도로 스트리밍</b>해 비교했습니다. 네 모델 모두 서울 리전에서 실행했고, 자체 호스팅한 세 모델은 같은 GPU(ml.g5.xlarge, A10G)를 썼습니다. 14가지 케이스, 모델당 {n_clips}개 클립입니다.</p>
</header>

<section><h2>결론</h2>
<div class="kpis">
<div class="kpi"><p>한국어 낭독 CER</p><b>{pct(e(T, ko)["cer"])}</b><span><span class="sw s1"></span>Transcribe가 가장 낮음</span></div>
<div class="kpi"><p>영어 낭독 WER</p><b>{pct(e(Q, en)["wer"])}–{pct(e(T, en)["wer"])}</b><span>Transcribe·Whisper·Qwen 사실상 동률</span></div>
<div class="kpi"><p>말 시작 → 맞는 자막 (한국어)</p><b>{sec(e(T, ko)["first_valid_from_onset_median"])}</b><span><span class="sw s1"></span>Transcribe 중앙값</span></div>
<div class="kpi"><p>Whisper 연속 발화 WER (영어)</p><b>{pct(e(W, "long-en")["wer"], 1)}</b><span><span class="sw s2"></span>낭독 {pct(e(W, en)["wer"], 1)} → 문장 유실</span></div>
</div>
<ul class="tldr">
<li><b>한국어 실시간 자막은 Transcribe가 가장 좋습니다.</b> 정확도, 맞는 자막이 뜨기까지의 시간, 확정 속도, 자막 안정성 모두 1위입니다. 약점은 전화 음질 영어(WER {pct(e(T, "phone-en")["wer"])})입니다.</li>
<li><b>Whisper는 쉼이 짧게 이어지는 긴 발화에서 문장을 통째로 잃습니다.</b> 또 1초마다 다시 디코딩하기 때문에, 한국어에서는 이미 보인 자막을 {pct(e(W, ko)["rewrite_ratio"], 0)} 비율로 고쳐 씁니다.</li>
<li><b>Qwen3-ASR은 전화 음질·빠른 말에 강하지만, 말이 없는 구간에 "네.", "그렇죠." 같은 말을 지어냅니다.</b> 한국어 확정도 말이 끝나고 {sec(e(Q, ko)["final_from_speech_end_median"])}로 가장 늦습니다.</li>
<li><b>Nemotron은 환각 0건·덮어쓰기 0%로 가장 매끄럽지만 정확도가 가장 낮습니다.</b> 잡음과 전화 대역에서 특히 약합니다.</li>
<li><b>리전이 결과를 바꿉니다.</b> 서울 클라이언트 기준으로 미국 동부와의 왕복은 {RTT["runtime.sagemaker.us-east-1.amazonaws.com"]["tcp_rtt_ms_median"]} ms, 서울은 {RTT["runtime.sagemaker.ap-northeast-2.amazonaws.com"]["tcp_rtt_ms_median"]} ms입니다. Transcribe us-east-1은 한국어 숫자를 한글 수사로 출력해 CER이 {pct(e("transcribe-us", ko)["cer"])}였습니다.</li>
</ul>
</section>

<section><h2>지연 — 시간 흐름으로 보기</h2>
<p class="hint">클립 하나를 골라 오디오 시간축 위에서 각 모델이 <b>화면에 보여 준 자막 글자 수</b>를 그렸습니다. 회색 띠는 실제 말소리 구간, 점선은 정답 길이입니다. 선이 <b>내려가면</b> 이미 보인 글자를 고친 것이고, 말소리가 없는 곳에서 <b>올라가면</b> 환각입니다. 긴 스트림에서 선이 <b>평평해지면</b> 놓친 문장입니다. 점은 확정(final) 시점입니다. 차트 위에 마우스를 올리면 그 순간 각 모델의 자막을 볼 수 있습니다.</p>
<div class="controls"><label>케이스 <select id="tl-case"></select></label><label>클립 <select id="tl-clip"></select></label></div>
<div class="legend">{line_legend}<span><span class="band"></span>말소리 구간</span><span><span class="dash"></span>정답 길이</span><span>● 확정</span></div>
<div id="timeline" class="chart wide"></div>
<p id="tl-ref" class="note"></p>
</section>

<section><h2>지연 — 클립별 분포</h2>
<p class="hint">점 하나가 클립 하나이고, 세로 막대는 중앙값입니다. <b>첫 유효 자막</b>은 말을 시작한 뒤 정답의 앞 두 글자로 시작하는 자막이 처음 보이기까지의 시간입니다. <b>최종 확정</b>은 말이 끝난 뒤 마지막 확정 문장이 나오기까지의 시간입니다.</p>
<div class="controls seg" id="strip-lang"><button data-v="ko" class="on">한국어 낭독</button><button data-v="en">영어 낭독</button></div>
<div class="charts">
<figure><figcaption>말 시작 → 첫 유효 자막 (초)</figcaption><div id="strip-valid" class="chart"></div></figure>
<figure><figcaption>말 끝 → 최종 확정 (초)</figcaption><div id="strip-final" class="chart"></div></figure>
</div>
<p class="note">Qwen 한국어에서 오른쪽 끝(▸)으로 밀려난 점은 지연이 아닙니다. 첫 단어를 틀리게 인식해("다리 밑" → "다름이") "앞 두 글자" 조건을 늦게 만족한 경우입니다.</p>
</section>

<section><h2>지연 — 케이스별 중앙값</h2>
<div class="legend">{legend}</div>
<div class="charts">
<figure><figcaption>말 시작 → 첫 유효 자막 (초)</figcaption><div id="lat-valid" class="chart"></div></figure>
<figure><figcaption>말 끝 → 최종 확정 (초)</figcaption><div id="lat-final" class="chart"></div></figure>
</div>
<p class="note">"–"는 첫 문장 앞부분을 끝내 맞히지 못해 유효 자막이 없었던 경우입니다(Nemotron 한국어 2분 연속). 3초를 넘는 값은 ▸로 표시했습니다.</p>
{value_table(lat_rows)}
</section>

<section><h2>정확도 — 케이스별</h2>
<div class="legend">{legend}</div>
<div class="charts">
<figure><figcaption>한국어 CER (%) · 낮을수록 좋음</figcaption><div id="acc-ko" class="chart"></div></figure>
<figure><figcaption>영어 WER (%) · 낮을수록 좋음</figcaption><div id="acc-en" class="chart"></div></figure>
</div>
<div class="charts">
<figure><figcaption>한국어 CER — 숫자 없는 문장만 (%)</figcaption><div id="acc-ko-nd" class="chart"></div></figure>
<div class="aside">
<p><b>왜 따로 보나요?</b> 정답은 "15미터, 2011년"처럼 숫자로 적혀 있는데, 모델마다 숫자를 쓰는 방식이 다릅니다. 예를 들어 Nemotron은 "십오 미터, 이천십일 년"처럼 한글로 씁니다. 숫자가 없는 문장만 보면 표기 차이를 뺀 실제 인식력에 가깝습니다.</p>
<p>이 기준으로 한국어 낭독은 Transcribe와 Whisper가 {pct(e(T, ko)["cer_no_digits"])}로 같고, Nemotron은 {pct(e(N, ko)["cer"])}에서 {pct(e(N, ko)["cer_no_digits"])}로 내려갑니다.</p>
</div>
</div>
{value_table(acc_rows)}
<ul class="obs">
<li><b>잡음</b>: Nemotron만 영어 WER이 {pct(e(N, en)["wer"])}에서 {pct(e(N, "noise-en")["wer"])}로 크게 올랐습니다.</li>
<li><b>전화 대역 영어</b>: Qwen {pct(e(Q, "phone-en")["wer"])}, Whisper {pct(e(W, "phone-en")["wer"])}였고, Transcribe {pct(e(T, "phone-en")["wer"])}와 Nemotron {pct(e(N, "phone-en")["wer"])}은 크게 약해졌습니다.</li>
<li><b>연속 발화</b>: Whisper 오류율이 한국어 {pct(e(W, "long-ko")["cer"])}, 영어 {pct(e(W, "long-en")["wer"])}로 급증했습니다. 위 시간 흐름 차트에서 "영어 1.6분 연속"을 고르면 선이 평평해지는 구간이 보입니다.</li>
</ul>
</section>

<section><h2>자막 안정성</h2>
<div class="legend">{legend}</div>
<div class="charts">
<figure><figcaption>덮어쓰기 비율 (%) · 이미 보인 글자를 고친 갱신의 비율</figcaption><div id="rewrite" class="chart"></div></figure>
<figure><figcaption>자막 갱신 간격 중앙값 (초)</figcaption><div id="interval" class="chart"></div></figure>
</div>
{value_table(stream_rows)}
<p class="note">Nemotron은 토큰이 나오는 대로 붙이기 때문에 갱신 간격이 0초에 가깝습니다. Transcribe는 약 0.5초, Whisper와 Qwen은 청크 크기인 약 1초마다 갱신합니다.</p>
</section>

<section><h2>견고성 — 혼용·짧은 응답·환각</h2>
<div class="legend">{legend}</div>
<div class="charts three" id="robust"></div>
{value_table(robust_rows)}
<p class="note">한영 혼용은 Polly 한국어 음성이 영어 용어를 한국식으로 발음한 합성음입니다. 그래서 영문 표기와 표준 한글 표기(쿠버네티스, 노션, 콜드 스타트 등)를 모두 인식으로 인정했습니다. 영문을 그대로 살린 경우는 모델마다 0–1개였습니다.</p>
</section>

<section><h2>리전·GPU 대조</h2>
<p class="hint">조건 하나만 바꿔 같은 낭독 케이스를 측정했습니다. 회색 막대가 비교 기준, 색 막대가 본 비교에서 쓴 조건입니다.</p>
<div id="controls"></div>
<div class="charts">
<figure><figcaption>서울 클라이언트 → 엔드포인트 TCP 왕복 (ms)</figcaption><div id="rtt" class="chart"></div></figure>
<div class="aside">
<p><b>Whisper</b>: 같은 모델과 같은 GPU를 리전만 바꿔 측정했고, 정확도는 완전히 같았습니다. 바뀐 것은 지연뿐입니다.</p>
<p><b>Transcribe</b>: us-east-1은 한국어 숫자를 "이천십일년 년"처럼 출력했고, 영어 WER도 더 높았습니다. 왕복 지연만으로는 설명되지 않는 차이입니다.</p>
<p><b>Qwen</b>: GPU에 따라 출력이 몇 글자 달라졌지만 지연은 같았습니다.</p>
</div>
</div>
</section>

<section><h2>문장별 원문</h2>
<p class="hint">빨간 셀은 말소리가 없는데 나온 출력(환각)입니다.</p>
{"".join(f'<details><summary>{CASE_NAME[c]}</summary>{text_table(c)}</details>' for c in ["long-en", "long-ko", "codeswitch-ko", "short", "nonspeech-ko", "nonspeech-en", "read-ko", "read-en", "noise-ko", "noise-en", "phone-ko", "phone-en", "fast-ko", "fast-en"])}
</section>

<section><h2>비교 대상과 측정 방법</h2>
<table class="models">
<thead><tr><th></th>{provider_head()}</tr></thead>
<tbody>
<tr><th>모델</th><td>Amazon Transcribe Streaming<small>관리형 · 모델 버전 비공개 · ko-KR / en-US</small></td>
<td><code>openai/whisper-large-v3-turbo</code><small>809M 파라미터</small></td>
<td><code>Qwen/Qwen3-ASR-1.7B</code><small>vLLM · bfloat16</small></td>
<td><code>nvidia/nemotron-3.5-asr-streaming-0.6b</code></td></tr>
<tr><th>스트리밍 방식</th><td>네이티브 스트리밍 (부분 → 확정)</td><td>VAD로 자른 발화를 1초마다 재디코딩</td>
<td>1초 청크 · 누적 오디오 + 이전 텍스트 접두</td><td>캐시 기반 RNN-T, 560 ms 청크</td></tr>
<tr><th>실행 환경</th><td>서울 · 관리형</td><td>서울 · ml.g5.xlarge</td><td>서울 · ml.g5.xlarge</td><td>서울 · ml.g5.xlarge</td></tr>
</tbody></table>
<ul class="cond">
<li><b>입력</b>: 16 kHz·mono·PCM16 WAV를 160 ms 프레임으로 실제 녹음 속도에 맞춰 보냈습니다. 언어는 ko-KR / en-US로 지정했고, 앱과 같은 스트리밍 어댑터를 썼습니다.</li>
<li><b>음성</b>: 실제 사람 음성은 FLEURS 테스트 세트 0–9행(한국어 111초, 영어 91초)입니다. 다음 케이스들은 이 음성에서 조건 하나만 바꿔 만들었습니다.
 <ul>
 <li>잡음: 역재생 babble 70% + 핑크 노이즈 30%, SNR 10 dB</li>
 <li>1.25배속: 피치 유지</li>
 <li>전화 대역: 8 kHz G.711 μ-law</li>
 <li>연속: 0.6초 간격으로 이어 붙임</li>
 </ul>
 한영 혼용과 짧은 응답은 Amazon Polly 합성음입니다.</li>
<li><b>채점</b>: 확정 문장만 채점했습니다. 대소문자와 문장부호는 무시했고, 숫자·수사는 변환하지 않았습니다. 발화 시작과 끝은 에너지 기반 VAD(20 ms 프레임, 60 ms 이상 연속)로 클립마다 구했습니다.</li>
<li><b>반복성</b>: 낭독 케이스는 2회 측정했습니다. 정확도는 4개 모델 모두 같았고, 지연 중앙값 차이는 0.1초 안팎이었습니다. 표본이 케이스당 5–10개라서, 0.2초 미만의 지연 차이나 오류 1–2개 차이는 순위로 해석하지 마세요.</li>
<li><b>평가하지 않은 것</b>: 실제 회의 녹음, 겹치는 발화, 화자 분리, 동시 접속 처리량, 콜드 스타트, 브라우저·앱·번역 구간의 지연.</li>
</ul>
</section>
"""
    template = (HERE / "report_template.html").read_text()
    return template.replace("{{BODY}}", body).replace("{{DATA}}", json.dumps(chart_data(), ensure_ascii=False))


if __name__ == "__main__":
    (HERE / "report.html").write_text(build())
    print(HERE / "report.html", (HERE / "report.html").stat().st_size // 1024, "KB")
