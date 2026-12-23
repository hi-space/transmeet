---
description: Nemotron 3.5 ASR 0.6B 샘플의 로컬 검증 결과
---

# 검증 기록

2026-10-29, Linux / Python 3.12.11의 새 가상환경에서 `requirements-test.txt`를 설치한 뒤
**56개 테스트를 통과**했습니다. 설치된 패키지의 의존성 충돌은 없습니다.

검증 항목은 배포 API 입력 형식, 샘플 엔드포인트 이름 제한, 중복 적용과 명시적 갱신,
README에서 직접 추출한 오디오 송수신 스니펫, 서버 WebSocket 규약입니다.
WAV 헤더 제외, 짧은 마지막 오디오, 분할된 한글 응답, `final`·`ended` 수신 및 오류 처리를 검사했습니다.
Docker COPY 대상, Python/Bash 구문, IAM 정책 템플릿과 상대 링크도 확인했습니다.

on-demand 추가 검증에는 엔드포인트 없이 배포 준비, 기동 상태 대기, 세션 소유권,
생성 경합, 기동 실패·타임아웃 시 정리, 삭제 중 리소스 소멸, 비정상 대기 시간 거절을 포함합니다.
README 진입점이 WAV 검사 → 기동 → 스트리밍 → 정리 순서를 지키는지도 확인했습니다.
이 방식은 엔드포인트 생성·삭제이며 네이티브 Inference Component scale-to-zero는 아닙니다.

실제 GPU 이미지의 신규 빌드, ECR 업로드, SageMaker 엔드포인트 생성·호출은
패키징 검증에 포함하지 않습니다. 배포 전 계정의 IAM·모델 접근·GPU 할당량과 용량을 확인합니다.
서울 아티팩트 조회는 AWS API가 필요하므로 로컬 계획 출력 검사는 `us-east-1`에서 수행했습니다.

테스트용 Starlette 0.41.3 / AnyIO 4.15.1 조합은 `BlockingPortal` 별칭의 폐기 예정 경고를
출력합니다. 테스트 실패는 아닙니다.

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements-test.txt
python -m pytest -q
```
