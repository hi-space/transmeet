---
description: 대기 중 GPU를 두지 않는 on-demand 모드와 SageMaker 네이티브 scale-to-zero의 차이
---

# 필요할 때 GPU 프로비저닝하기

이 샘플의 **on-demand 모드는 엔드포인트를 생성·삭제하는 방식**입니다. 대기 중에는 모델 정의와 엔드포인트 설정만 남기고, 호출할 때 GPU 엔드포인트를 생성합니다. 연결된 엔드포인트 안의 인스턴스 수를 0으로 변경하는 네이티브 자동 스케일링과는 다릅니다.

실행 명령은 [Qwen](qwen/README.md), [Whisper](whisper/README.md), [Nemotron](nemotron/README.md) 가이드의 **5.1절**에 있습니다.

### 1. 두 방식의 차이

| 항목 | 이 샘플의 on-demand 모드 | AWS 네이티브 scale-to-zero |
|---|---|---|
| 대기 상태 | 엔드포인트 없음; 모델·설정 보존 | 엔드포인트 유지, 인스턴스·컴포넌트 복제본 0 |
| 기동 계기 | 로컬 Python 스니펫의 제어 API 호출 | 알람·스케일링 정책 또는 컴포넌트 용량 변경 |
| 추론 시작 | `InService`와 실제 인스턴스 1대 확인 후 연결 | 용량 확보 전 호출은 실패할 수 있어 재시도 필요 |
| 사용 후 처리 | 해당 세션이 생성한 엔드포인트 삭제 | 유휴 상태에 따라 복제본·인스턴스 축소 |
| 이번 폴더의 제공 범위 | 배포 옵션, 준비 대기/삭제 도구, README 스니펫 | 개념·전제 조건 설명; 실행 옵션은 제공하지 않음 |

공식 [scale-to-zero 문서](https://docs.aws.amazon.com/sagemaker/latest/dg/endpoint-auto-scaling-zero-instances.html)는 Inference Component와 `MinInstanceCount=0`, 복제본 축소·확대 정책 및 0대 상태에서의 기동 알람을 설명합니다. 현재 [양방향 스트리밍 API의 입력](https://docs.aws.amazon.com/sdk-for-python/v4/reference/clients/sagemaker-runtime-http2/operations/invoke_endpoint_with_bidirectional_stream/)에는 `InferenceComponentName` 선택 필드가 없습니다. 이것만으로 모든 조합이 불가능하다고 단정하지 않으며, **이 샘플의 스트리밍 컨테이너와 네이티브 scale-to-zero를 조합한 실제 동작은 확인하지 않았습니다.**

| 확인 항목 | 근거 수준 | 확인일 | 재확인 기한 |
|---|---|---|---|
| 네이티브 scale-to-zero의 Inference Component 전제 | `documented` — AWS 공식 문서 | 2026-10-29 | 2026-11-12 |
| 현재 양방향 API의 컴포넌트 선택 필드 부재 | `documented` — AWS 공식 API 문서 | 2026-10-29 | 2026-11-12 |
| 위 두 기능의 실제 조합 및 각 리전 동작 | `needs-check` — 실계정 호출 미수행 | 2026-10-29 | 2026-11-12 |

따라서 `InitialInstanceCount=0`만 넣거나 배치 추론용 스케일링 코드를 그대로 복사하는 대신, 기존 스트리밍 경로를 유지하는 엔드포인트 생성·삭제 모드를 제공합니다.

### 2. 샘플의 실행 흐름

```mermaid
flowchart TD
    A["deploy.py --on-demand --apply<br/>모델·설정만 준비"] --> B["대기: 엔드포인트 없음"]
    B --> C["WAV 형식 확인"]
    C --> D["세션 태그와 함께 엔드포인트 생성"]
    D --> E["InService·인스턴스 1대까지 대기"]
    E --> F["새 인증 정보로 양방향 스트리밍 연결"]
    F --> G["마지막 final·ended 수신"]
    G --> H["SDK 연결 종료"]
    H --> I["자신의 세션 태그 확인 후 엔드포인트 삭제"]
    I --> B
```

준비 대기는 기본 3,600초로 제한합니다. GPU 확보·모델 로딩이 끝날 때까지 음성을 보내지 않습니다. 동일한 모델·엔드포인트 설정을 다음 실행에서 재사용하더라도 GPU 할당과 모델 로딩은 다시 필요하므로 기동 시간이 줄어든다고 보장하지 않습니다.

### 3. 세션과 비용

- **단일 사용자 실습용**입니다. 자동 모드는 이미 존재하는 엔드포인트를 빌려 쓰지 않습니다. 실행 중인 이름이 있으면 오류로 중단하므로, 다른 사람의 세션을 자동 종료하지 않습니다.
- 생성 요청이 경합하더라도 `SampleSessionId` 태그가 다른 엔드포인트를 자동 삭제하지 않습니다. 이 검사는 애플리케이션 수준의 보호이며, 분산 잠금이나 운영 서비스의 세션 관리자를 대신하지 않습니다.
- 정상 종료와 Python 예외에서는 자신의 엔드포인트 삭제를 시도하고 삭제 완료를 기다립니다. 강제 종료, 머신 중단, 네트워크·권한 오류에서는 리소스가 남을 수 있으므로 `endpoint_lifecycle.py status`와 `stop`으로 확인·정리합니다.
- 엔드포인트가 없는 동안 해당 엔드포인트의 GPU를 유지하지 않습니다. **전체 AWS 비용이 0이라는 뜻은 아닙니다.** ECR 이미지·CloudWatch 로그 등은 남습니다. 실제 비용은 해당 서비스 요금을 확인합니다.
- 생성·삭제 권한이 있는 신뢰할 수 있는 Python 실행 환경에서 사용합니다. 일반 사용자 브라우저에 이 제어 권한을 넘기는 구조가 아닙니다.

### 4. 수동 운영과 복구

각 모델 디렉터리에서, 그 디렉터리의 설정을 로드한 상태로 사용합니다.

```bash
python endpoint_lifecycle.py status \
  --plan deployment-plan.json --region "$AWS_REGION"

# 자동 정리에 실패했거나 실습을 끝낸 후
python endpoint_lifecycle.py stop \
  --plan deployment-plan.json --region "$AWS_REGION"
```

`NotCreated`는 이 도구가 표시하는 "엔드포인트 없음" 상태입니다. 네이티브 SageMaker 상태 이름이 아닙니다. 수동 `stop`은 계획에 기록된 구성과 일치하는 엔드포인트를 삭제하므로 실행 중인 사용자가 없는지 확인한 뒤 사용합니다.

여러 파일을 연속해서 처리할 때는 `start`로 한 번 기동하고 `ON_DEMAND=false`로 기존 엔드포인트를 재사용한 다음, 모든 사용이 끝나면 `stop`으로 정리할 수도 있습니다. 자동 모드와 수동 모드를 동시에 실행하지 않습니다.

### 5. 검증 범위

준비만 하는 배포, 기동 대기, 타임아웃, 모델 실패, 이름 경합, 세션 소유권과 정리 순서를 로컬 테스트로 확인합니다. 실제 SageMaker 생성·삭제, GPU 할당량과 용량, 권한 적용, 물리적 과금 종료 시점은 이 변경의 검증에 포함하지 않습니다.
