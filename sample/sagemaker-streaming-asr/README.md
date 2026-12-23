---
description: Qwen, Whisper, Nemotron을 각각 SageMaker 양방향 스트리밍 엔드포인트로 배포하는 독립 샘플 모음
---

# SageMaker 음성 인식 스트리밍 샘플

**브라우저로 읽으려면 [index.html](index.html)을 여세요.** 모델별 목차, 전체 검색, 코드 복사와 운영 방식 비교를 제공합니다. 문서·그림·글꼴을 이 폴더에 포함했으므로 별도 서버나 인터넷 연결 없이 읽을 수 있습니다.

Qwen, Whisper, Nemotron을 각각 [Amazon SageMaker AI](https://docs.aws.amazon.com/sagemaker/latest/dg/whatis.html)에 배포하는 샘플입니다. 모델별 디렉터리에 컨테이너 소스, 배포 스크립트, 한국어 배포 가이드, 오디오 송수신 스니펫과 로컬 테스트를 모았습니다.

**이 `sagemaker-streaming-asr` 폴더 전체를 복사해 전달하면 됩니다.** 세 모델의 코드와 설명서가 모두 들어 있어 원본 저장소를 따로 받을 필요가 없습니다. 받는 사람은 이 README를 열고, 아래에서 사용할 모델의 배포 가이드로 이동합니다.

| 모델 | 배포 가이드 | 기본 리전 | 기본 GPU 인스턴스 |
|---|---|---|---|
| Qwen3-ASR-1.7B | [qwen/README.md](qwen/README.md) | 서울 `ap-northeast-2` | `ml.g6.2xlarge` 1대 |
| Whisper large-v3-turbo | [whisper/README.md](whisper/README.md) | 버지니아 북부 `us-east-1` | `ml.g5.2xlarge` 1대 |
| Nemotron 3.5 ASR 0.6B | [nemotron/README.md](nemotron/README.md) | 서울 `ap-northeast-2` | `ml.g5.xlarge` 1대 |

표의 리전과 인스턴스는 이 샘플의 기본값이며 AWS 전체 지원 범위가 아닙니다. Qwen과 Whisper 배포 스크립트에는 아티팩트 리전 제한이 있습니다.

상시 실행이 필요하지 않으면 **`on-demand` 모드**를 선택할 수 있습니다. 모델과 설정만 준비하고, README의 송수신 스니펫 실행 시 엔드포인트를 생성해 준비를 기다린 뒤 사용이 끝나면 삭제합니다. 대기 중에는 GPU 엔드포인트가 없습니다. 네이티브 0대 자동 스케일링과의 차이 및 제한은 [ON_DEMAND.md](ON_DEMAND.md), 실행 방법은 각 모델 README의 **5.1절**에 있습니다.

### 1. 포함된 내용

각 모델 디렉터리는 다음을 포함합니다.

- `deploy.py`: 계획 출력과 명시적 `--apply` 배포.
- `endpoint_lifecycle.py`: on-demand 엔드포인트 준비 대기, 세션별 정리 및 상태/시작/중지 명령.
- `inference/`: Dockerfile, 서버, 모델 실행 코드, 발화 처리 코드와 패키지 파일.
- `settings.example.env`: 계정에 맞춰 바꿀 설정 예시.
- `iam/`: SageMaker 실행 역할의 신뢰 정책과 권한 템플릿.
- `requirements-*.txt`: 배포, 송수신, 로컬 테스트에 필요한 Python 의존성.
- `README.md`: 인증, 역할 설정, 이미지 빌드·업로드, 배포·갱신, 호출, 문제 해결, 삭제 절차.
- `tests/`: 실제 README 스니펫, 배포 계획, 서버 스트리밍 프로토콜 테스트.
- `SOURCE.json`: 원본 저장소·커밋·파일 해시와 공유용 수정 내역.

모델 가중치, 컨테이너 이미지, 오디오 녹음, 실제 계정 설정이나 AWS 자격 증명은 포함하지 않습니다. 송수신 예제는 **README 안의 실행 가능한 Python 스니펫**으로 제공하며, 별도의 TransMeet 백엔드는 필요하지 않습니다.

### 2. 실행 순서

1. 사용할 모델 디렉터리에서 Python 3.12 가상환경과 AWS 인증을 준비합니다.
2. `settings.example.env`를 복사해 리소스 이름과 리전을 설정합니다.
3. 모델 파일과 ECR 이미지를 읽을 SageMaker 실행 역할을 준비합니다.
4. Docker 이미지를 `linux/amd64`로 빌드하고 ECR에 업로드합니다.
5. `deploy.py`의 계획을 확인하고 `--apply --wait`로 배포합니다.
6. README 스니펫을 `stream_wav.py`로 저장하고 준비한 WAV 파일로 호출합니다.
7. 실습 후 README의 정리 절차로 생성한 리소스를 삭제합니다.

기본 `warm` 모드에서는 요청이 없어도 엔드포인트를 유지하므로 7번 정리를 직접 실행해야 합니다. `on-demand` 스니펫은 자신이 만든 엔드포인트를 종료 시 삭제하지만, 프로세스 강제 종료나 AWS 오류 때는 남을 수 있으므로 상태/중지 명령으로 확인합니다. 두 모드 모두 ECR 이미지·모델 정의·엔드포인트 설정은 최종 정리 전까지 유지합니다.

### 3. 모델별 스트리밍 방식

세 샘플은 같은 오디오·자막 메시지 규약을 사용하지만 모델의 내부 처리 방식은 다릅니다.

| 모델 | 모델 처리 방식 | 부분 자막 처리 |
|---|---|---|
| Qwen | 공식 vLLM 기반 스트리밍 API와 발화별 상태 | 이전 가설 전체를 갱신 |
| Whisper | 누적 발화를 1초 또는 2초마다 재인식 | 이전 가설 전체를 갱신 |
| Nemotron | 발화별 음성 특징·디코더 캐시를 이어서 처리 | 이전 가설 전체를 갱신 |

클라이언트는 작은 오디오 청크를 보내고 결과를 동시에 받습니다.

```mermaid
sequenceDiagram
    participant C as WAV 클라이언트
    participant S as SageMaker 엔드포인트
    C->>S: start (언어, 16 kHz, 모델 처리 간격)
    S-->>C: ready
    loop 오디오 전송
        C->>S: PCM16 바이너리
        S-->>C: partial / final
    end
    C->>S: end
    S-->>C: 마지막 final (결과가 있는 경우)
    S-->>C: ended
```

`partial`은 같은 발화의 이전 가설을 대체하고 `final`만 확정 문장으로 누적합니다. `start`·`ready` 등은 이 샘플의 규약이며, 임의의 SageMaker 모델이 그대로 지원하는 메시지가 아닙니다.

### 4. 원본과 검증 범위

원본은 `hi-space/transmeet`의 커밋 `70335463872b4c2d65452ca5338af5ed08b21ee2`입니다. 추론 코드와 모델·AMI 설정을 유지하고, 배포 진입점을 `deploy.py`로 옮겼습니다. 리소스 이름과 태그는 공유용으로 바꿨으며 기존 애플리케이션 엔드포인트를 대상으로 하는 예외는 제거했습니다.

검증 항목과 결과는 [VERIFICATION.md](VERIFICATION.md)에 기록합니다. 이 배포 묶음을 만드는 과정에서 실제 GPU 엔드포인트를 새로 생성하거나 호출하지 않았습니다. 각 계정의 IAM, 모델 접근, GPU 할당량과 용량은 실제 배포 시 확인합니다.

### 5. HTML 가이드 수정과 재생성

읽기만 할 때는 설치가 필요하지 않습니다. 이 폴더 전체를 전달하고 `index.html`을 브라우저에서 열면 됩니다. 외부 AWS 문서 링크를 열거나 실제 배포를 실행할 때는 인터넷과 AWS 인증이 필요합니다.

Markdown을 수정한 뒤 HTML을 갱신할 때만 다음 명령을 실행합니다.

```bash
python -m pip install -r requirements-guide.txt
python build_guide.py
python build_guide.py --check
```

`guide-assets/`는 화면 스타일, 동작 코드, 글꼴과 미리 렌더링한 흐름도를 담습니다. 새 Mermaid 다이어그램을 추가했다면 Mermaid CLI를 설치한 환경에서 `python build_guide.py --render-diagrams`로 이미지를 함께 생성합니다. 기존 Markdown과 배포 코드는 HTML과 함께 그대로 제공됩니다.

### References

- [SageMaker 사용자 정의 추론 컨테이너](https://docs.aws.amazon.com/sagemaker/latest/dg/your-algorithms-inference-code.html)
- [양방향 실시간 추론 호출](https://docs.aws.amazon.com/sagemaker/latest/dg/realtime-endpoints-test-endpoints.html)
- [SageMaker 실행 역할](https://docs.aws.amazon.com/sagemaker/latest/dg/sagemaker-roles.html)
- [ECR 이미지 업로드](https://docs.aws.amazon.com/AmazonECR/latest/userguide/docker-push-ecr-image.html)
