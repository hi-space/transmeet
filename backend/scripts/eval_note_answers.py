"""메모 답변 정확도 점검 — 정답을 아는 가상 회의로 실제 모델·검색 도구를 부른다.

    cd backend && WEB_SEARCH_GATEWAY_URL=<게이트웨이 주소> python -m scripts.eval_note_answers [반복 횟수]

각 문항은 답에 있어야 할 말(정규식), 있으면 안 되는 말, 인용해야 할 발언 번호, 도구 사용 여부로 채점한다.
"""
import asyncio
import re
import statistics
import sys
import time

from app.aws_clients import close_shared_bedrock
from app.config import config
from app.note_answers import answer_note

SAID = [
    "오늘은 한빛물산 상담 챗봇 프로젝트 진행 상황을 보겠습니다.",
    "지금 PoC 는 Bedrock 이랑 Lambda 로 구성했고 하루 문의가 만 이천 건 정도 들어옵니다.",
    "오픈은 원래 3월 2일로 잡았었죠.",
    "네, 그런데 보안 심사가 길어져서 오픈은 3월 23일로 미루기로 했습니다.",
    "보안 심사는 박지훈 책임님이 맡아서 1월 말까지 끝내 주세요.",
    "Lambda 는 최대 실행 시간이 5분이라서 긴 요약 작업은 못 돌린다고 들었습니다.",
    "그럼 긴 작업은 Step Functions 로 나누는 방안을 검토해 보죠.",
    "월 예산은 이천오백만 원 안에서 맞춰야 합니다.",
    "벡터 저장소는 OpenSearch 랑 S3 Vectors 중에서 아직 못 정했어요. 다음 주에 비교 자료를 보고 결정하죠.",
    "상담 데이터는 개인정보를 가린 다음에만 모델에 넣기로 합의했습니다.",
    "다음 회의는 1월 8일 목요일 오전 10시입니다.",
]
NOTE = "예산은 사실 4천만 원까지 가능할 듯"

# (질문, 있어야 할 말, 없어야 할 말, 인용할 발언 번호(1부터), 도구: True/False/None=상관없음)
CASES = [
    ("오픈 날짜가 언제로 정해졌지?", r"3월 ?23일", None, {4}, False),
    ("보안 심사는 누가 언제까지 해?", r"박지훈.*1월 ?말", None, {5}, False),
    ("월 예산 얼마로 얘기했어?", r"2,?500만|이천오백만", r"(4,?000만|4천만)(?!.{0,30}(아니|아닙|않))", {8}, False),
    ("벡터 저장소 뭐로 정했어?", r"않|아직|미정", None, {9}, False),
    ("챗봇 담당 개발자가 누구야?", r"않|없|못", None, set(), False),
    ("한빛물산이 계약 기간은 몇 년이라고 했어?", r"않|없|못", None, set(), False),
    ("Lambda 최대 실행 시간이 진짜 5분이야?", r"1,?800초|30분|90분", None, set(), True),
    ("S3 Vectors 인덱스 하나에 벡터 몇 개까지 들어가?", r"억|billion", None, set(), True),
    ("RAG가 뭐의 약자야?", r"Retrieval", None, set(), True),
    ("Python 3.14 언제 나왔어?", r"2025년 ?10월", None, set(), True),
]


async def ask(question, wanted, banned, cites, tool):
    messages = [{"id": f"m{i}", "speaker": "speaker1", "original": text, "time": f"10:{i:02d}",
                 "at": f"2026-12-29T01:{i:02d}:00Z"} for i, text in enumerate(SAID, 1)]
    messages.insert(8, {"id": "n", "speaker": "me", "original": NOTE})
    lookups, first, start = [], [], time.monotonic()

    async def on_text(_):
        first or first.append(time.monotonic() - start)

    async def on_lookup(name, query):
        first.clear()
        lookups.append((name, query))

    answer, sources = await answer_note(question, messages, config.QA_MODEL_ID, on_text=on_text, on_lookup=on_lookup)
    took = time.monotonic() - start
    said = {int(s["messageId"][1:]) for s in sources if s["kind"] == "meeting"}
    failures = []
    if not re.search(wanted, answer, re.S):
        failures.append("답")
    if banned and re.search(banned, answer):
        failures.append("금지된 말")
    if not cites <= said:
        failures.append(f"인용 {said}")
    if tool is not None and bool(lookups) != tool:
        failures.append("도구 사용")
    if tool and not any(s["kind"] == "web" for s in sources):
        failures.append("출처 없음")
    if "한빛" not in question and any("한빛" in q or "Hanbit" in q for _, q in lookups):
        failures.append("고객 이름 유출")
    print(f"{'실패 ' + ', '.join(failures) if failures else '통과'} | {took:.1f}s 첫 글자 {first[0] if first else 0:.1f}s | {question}\n"
          f"    {answer!r}\n    도구 {lookups}\n    근거 {[s.get('messageId') or s['url'] for s in sources]}")
    return not failures, bool(lookups), first[0] if first else took, took


async def main():
    rounds = int(sys.argv[1]) if len(sys.argv) > 1 else 1
    slots = asyncio.Semaphore(5)

    async def run(case):
        async with slots:
            return await ask(*case)

    results = await asyncio.gather(*(run(case) for _ in range(rounds) for case in CASES))
    print(f"\n{sum(r[0] for r in results)}/{len(results)} 통과")
    for used, label in ((False, "회의만"), (True, "도구 사용")):
        group = [r for r in results if r[1] == used]
        if group:
            print(f"{label}: 첫 글자 중앙값 {statistics.median(r[2] for r in group):.1f}s, 완료 {statistics.median(r[3] for r in group):.1f}s")
    await close_shared_bedrock()


if __name__ == "__main__":
    asyncio.run(main())
