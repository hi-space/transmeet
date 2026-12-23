---
description: Nemotron 3.5 ASR 0.6B 모델을 SageMaker에 배포하고 오디오를 양방향 스트리밍하는 독립 실행 샘플
---

# Nemotron 3.5 ASR 0.6B SageMaker 스트리밍 샘플

[Amazon SageMaker AI](https://docs.aws.amazon.com/sagemaker/latest/dg/whatis.html)에 Nemotron 3.5 ASR 0.6B 추론 컨테이너를 배포하고, WAV 오디오를 조금씩 보내며 부분·확정 자막을 받습니다. 이 디렉터리만으로 이미지 빌드와 배포를 진행할 수 있으며, 원본 TransMeet 백엔드나 다른 모델 샘플은 필요하지 않습니다.

같은 발화의 음성 특징·디코더 캐시를 다음 오디오 조각에 이어서 사용합니다. 320ms 또는 560ms 모델 처리 설정을 제공합니다.

### 1. 구성과 기본값

| 항목 | 값 |
|---|---|
| 기본 리전 | `ap-northeast-2` |
| 기본 인스턴스 | `ml.g5.xlarge` 1대 |
| 스크립트에서 사용하는 인스턴스 | 기본 `ml.g5.xlarge`; 다른 크기는 할당량·가용성·AMI 호환성을 확인한 뒤 사용 |
| 기본 엔드포인트 | `sample-nemotron-streaming` |
| GPU 추론 AMI | `al2-ami-sagemaker-inference-gpu-3-1` |
| JumpStart 모델 식별자 | `huggingface-asr-nvidia-nemotron-3-5-asr-streaming-0-6b` |
| 가중치 아티팩트 버전 | `1.0.2` |
| 모델 처리 간격 | 320 / 560 ms; 기본 560 ms |
| 오디오 전송 간격 | 160ms; 모델 처리 간격과 별개 |
| 입력 | 16 kHz, mono, signed PCM16 little-endian |
| 언어 선택 | `ko-KR`, `en-US`, `auto` |

서울에서는 `DescribeHubContent`로 해당 리전의 아티팩트 URI를 조회합니다. 따라서 계획만 출력할 때도 AWS 인증과 조회 권한이 필요합니다. 컨테이너 시작 시 모델 아티팩트에 동봉된 오프라인 wheel을 설치하므로 임의의 Hugging Face 가중치 폴더로 대체할 수 없습니다.

여기서 리전·인스턴스 제한은 **이 샘플 코드의 설정**입니다. AWS 전체의 지원 범위를 뜻하지 않습니다. 다른 리전에 옮기려면 모델 아티팩트, ECR 이미지, GPU AMI와 할당량을 함께 확인해야 합니다.

| 파일 | 역할 |
|---|---|
| [deploy.py](deploy.py) | 모델·엔드포인트 설정 생성, 배포, 갱신 및 준비 상태 대기 |
| [endpoint_lifecycle.py](endpoint_lifecycle.py) | on-demand 기동·대기·세션별 삭제 및 상태 조회 |
| [settings.example.env](settings.example.env) | 리전·리소스 이름·모델 처리 간격 예시 |
| [inference/nemotron_streaming/Dockerfile](inference/nemotron_streaming/Dockerfile) | 추론 이미지 빌드 |
| [inference/nemotron_streaming/server.py](inference/nemotron_streaming/server.py) | `/ping`과 양방향 WebSocket 요청 처리 |
| [inference/nemotron_streaming/model_runtime.py](inference/nemotron_streaming/model_runtime.py) | 모델 로딩과 음성 인식 |
| [inference/nemotron_streaming/engine.py](inference/nemotron_streaming/engine.py) | 오디오 버퍼와 발화 경계 처리 |
| [inference/__init__.py](inference/__init__.py) | 컨테이너 안의 Python 패키지 경로 |
| [iam/](iam/) | 실행 역할 신뢰 정책과 권한 정책 템플릿 |
| [requirements-deploy.txt](requirements-deploy.txt) | 배포용 Python 의존성 |
| [requirements-client.txt](requirements-client.txt) | 아래 송수신 스니펫의 의존성 |
| [tests/](tests/) | 실제 README 스니펫을 읽어 검사하는 로컬 테스트 |
| [SOURCE.json](SOURCE.json) | 원본 커밋, 파일 해시와 공유용 변경 사항 |

배포 파일과 이미지, 모델 가중치의 관계는 다음과 같습니다.

```mermaid
flowchart LR
    A["이 폴더의 추론 코드"] --> B["Docker 이미지"]
    B --> C["ECR 이미지 저장소"]
    C --> E["SageMaker 엔드포인트"]
    D["JumpStart S3 모델 아티팩트"] --> E
    F["deploy.py"] --> E
```

가중치와 컨테이너 이미지는 이 폴더에 포함하지 않습니다. 배포 스크립트는 모델 파일을 S3에서 제공받도록 설정하며, 모델 로딩은 컨테이너에서 수행합니다. 원본 파일 출처와 재배포 조건은 [모델 페이지](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b)와 각 기반 이미지에서 확인할 수 있습니다.

### 2. 로컬 환경과 AWS 인증

Linux, macOS 또는 WSL2의 Bash에서 진행합니다. **이 README가 있는 디렉터리**를 작업 디렉터리로 사용하고, 아래 명령은 같은 셸에서 순서대로 실행합니다.

필요한 도구는 Python 3.12, [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), Docker와 Buildx입니다. 로컬에 대형 추론 이미지를 빌드할 디스크 공간도 필요합니다.

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements-deploy.txt

cp settings.example.env settings.env
# 필요하면 settings.env에서 리소스 이름과 AWS_PROFILE을 수정합니다.
set -a
source settings.env
set +a

set -euo pipefail
aws sts get-caller-identity
export AWS_ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
export ECR_REGISTRY="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
```

AWS 인증은 기존 프로파일·SSO·실행 환경의 역할을 사용합니다. SSO 프로파일을 사용하는 경우 먼저 `aws sso login --profile 프로파일이름`을 실행합니다. 액세스 키를 코드나 공유 파일에 기록하지 않습니다.

기본 이름과 충돌하는 리소스가 있으면 `settings.env`에서 이름을 바꿉니다. 엔드포인트는 `sample-nemotron-streaming-demo`처럼 기본 접두사를 유지합니다. 기본 `warm` 모드는 GPU 인스턴스 1대를 유지합니다. 필요할 때만 기동하려면 **5.1절**을 사용하고, 실습 리소스를 완전히 정리하려면 **9절**을 따릅니다.

### 3. IAM 실행 역할 준비

[IAM 실행 역할](https://docs.aws.amazon.com/sagemaker/latest/dg/sagemaker-roles.html)은 SageMaker가 ECR 이미지와 모델 파일을 읽을 때 사용합니다. **명령을 실행하는 사람의 권한과는 별개**입니다.

| 주체 | 필요한 권한 |
|---|---|
| 배포 명령을 실행하는 사용자·역할 | SageMaker 모델·엔드포인트 설정·엔드포인트의 생성/조회/갱신/삭제와 태그 추가, ECR 저장소 생성/조회/이미지 업로드, 해당 실행 역할의 `iam:PassRole` |
| 로그 조회·리소스 정리 명령을 실행하는 사용자·역할 | 해당 로그 그룹의 `logs:FilterLogEvents`, `logs:DeleteLogGroup` 및 샘플 저장소의 `ecr:DeleteRepository` |
| 아래 IAM 생성 명령을 실행하는 사용자·역할 | `iam:CreateRole`, `iam:PutRolePolicy`, `iam:GetRole`; 정리 시 `iam:DeleteRolePolicy`, `iam:DeleteRole` |
| SageMaker 실행 역할 | 해당 S3 아티팩트 읽기, 해당 ECR 이미지 읽기, 엔드포인트 로그·메트릭 기록 |
| on-demand 스니펫·관리 도구 실행 주체 | 해당 샘플 엔드포인트의 `sagemaker:CreateEndpoint`, `DescribeEndpoint`, `DeleteEndpoint`, `AddTags`, `ListTags`와 해당 설정의 `sagemaker:DescribeEndpointConfig`; 스트리밍 호출 권한도 필요 |
| 송수신 스니펫을 실행하는 사용자·역할 | `sagemaker:InvokeEndpointWithBidirectionalStream`을 `arn:aws:sagemaker:ap-northeast-2:계정ID:endpoint/엔드포인트이름`에 허용 |

`us-east-1` 외 리전에서 배포할 때는 배포 사용자에게 `sagemaker:DescribeHubContent`도 필요합니다.
계정 정책이나 권한 경계가 있으면 관리자에게 위 권한을 요청합니다.

아래는 **이 샘플 전용 역할을 새로 만드는 예시**입니다. 기존 역할을 쓰려면 해당 역할에 같은 이미지·아티팩트 접근 권한이 있는지 확인하고 `SAGEMAKER_ROLE_ARN`을 직접 설정한 뒤 4절로 이동합니다.

먼저 실제 모델 아티팩트 URI를 확인합니다.

```bash
export ARTIFACT_URI="$(python - <<'PY'
import json
import os
import boto3
import deploy

region = os.environ["AWS_REGION"]
if region == "us-east-1":
    print(deploy.ARTIFACT)
else:
    metadata = boto3.client("sagemaker", region_name=region).describe_hub_content(
        HubName="SageMakerPublicHub", HubContentType="Model",
        HubContentName="huggingface-asr-nvidia-nemotron-3-5-asr-streaming-0-6b",
        HubContentVersion="1.0.2",
    )
    print(json.loads(metadata["HubContentDocument"])["HostingArtifactUri"])
PY
)"
```

실행 역할 정책 템플릿에 현재 계정과 모델 경로를 넣습니다.

```bash
python - <<'PY'
import json
import os
from pathlib import Path
from string import Template
from urllib.parse import urlparse

artifact = urlparse(os.environ["ARTIFACT_URI"])
if artifact.scheme != "s3" or not artifact.netloc or not artifact.path.strip("/"):
    raise ValueError("Expected an S3 model artifact prefix")
values = dict(os.environ)
values["ARTIFACT_BUCKET"] = artifact.netloc
values["ARTIFACT_PREFIX"] = artifact.path.lstrip("/")
template = Path("iam/execution-policy.template.json").read_text()
policy = json.loads(Template(template).substitute(values))
Path("iam/execution-policy.json").write_text(json.dumps(policy, indent=2) + "\n")
PY

aws iam create-role \
  --role-name "$ROLE_NAME" \
  --assume-role-policy-document file://iam/trust-policy.json
aws iam put-role-policy \
  --role-name "$ROLE_NAME" \
  --policy-name sample-inference \
  --policy-document file://iam/execution-policy.json
export SAGEMAKER_ROLE_ARN="$(aws iam get-role \
  --role-name "$ROLE_NAME" --query Role.Arn --output text)"
```

S3 권한은 위에서 확인한 아티팩트 접두사, ECR 읽기 권한은 현재 샘플 저장소로 제한합니다. AWS가 관리하는 모델 파일을 읽는 예시이며 이 샘플에는 모델 가중치 자체를 넣지 않습니다.

### 4. 컨테이너 빌드와 ECR 업로드

[Amazon ECR](https://docs.aws.amazon.com/AmazonECR/latest/userguide/docker-push-ecr-image.html)은 SageMaker가 읽을 Docker 이미지를 보관합니다. 처음 실행할 때 저장소를 생성합니다. 이미 샘플 전용 저장소를 만들었다면 `create-repository` 명령만 생략합니다.

```bash
aws ecr create-repository \
  --region "$AWS_REGION" \
  --repository-name "$ECR_REPOSITORY" \
  --image-tag-mutability IMMUTABLE

aws ecr get-login-password --region "$AWS_REGION" |
  docker login --username AWS --password-stdin "$ECR_REGISTRY"
export IMAGE_TAG="$(date -u +%Y%m%dT%H%M%SZ)"
export IMAGE_TAG_URI="${ECR_REGISTRY}/${ECR_REPOSITORY}:${IMAGE_TAG}"

docker buildx build --platform linux/amd64 --load \
  -f inference/nemotron_streaming/Dockerfile \
  -t "$IMAGE_TAG_URI" .
docker push "$IMAGE_TAG_URI"

export IMAGE_DIGEST="$(aws ecr describe-images \
  --region "$AWS_REGION" --repository-name "$ECR_REPOSITORY" \
  --image-ids imageTag="$IMAGE_TAG" \
  --query 'imageDetails[0].imageDigest' --output text)"
[[ "$IMAGE_DIGEST" == sha256:* ]]
export IMAGE_URI="${ECR_REGISTRY}/${ECR_REPOSITORY}@${IMAGE_DIGEST}"
```

`Dockerfile`은 샘플 루트 기준으로 `inference/`를 복사하므로, `inference/nemotron_streaming/` 안으로 이동해서 빌드하지 않습니다. Apple Silicon에서도 위 명령의 `linux/amd64`를 유지합니다. 배포할 때는 태그 대신 고정된 `@sha256:` 이미지 식별자를 사용합니다.

### 5. 계획 확인과 SageMaker 배포

먼저 계획을 파일로 저장합니다. 이 단계는 모델·엔드포인트를 생성하지 않습니다. 이때 리전별 아티팩트 조회는 수행할 수 있습니다.

```bash
python deploy.py \
  --image "$IMAGE_URI" \
  --role "$SAGEMAKER_ROLE_ARN" \
  --region "$AWS_REGION" \
  --endpoint "$ENDPOINT" \
  --instance "$INSTANCE_TYPE" \
  --record deployment-plan.json
```

`deployment-plan.json`에서 모델 URI, 실행 역할, 엔드포인트 이름과 인스턴스를 확인한 뒤 같은 명령에 `--apply --wait`를 추가합니다.

```bash
python deploy.py \
  --image "$IMAGE_URI" \
  --role "$SAGEMAKER_ROLE_ARN" \
  --region "$AWS_REGION" \
  --endpoint "$ENDPOINT" \
  --instance "$INSTANCE_TYPE" \
  --record deployment-plan.json \
  --apply --wait

aws sagemaker describe-endpoint \
  --region "$AWS_REGION" --endpoint-name "$ENDPOINT" \
  --query '{Status:EndpointStatus,FailureReason:FailureReason}'
```

정상 상태는 `InService`입니다. `--wait`가 제한 시간에 도달해도 AWS의 리소스가 자동 삭제되는 것은 아니므로, 상태를 조회한 뒤 기다리거나 정리합니다.

| 옵션 | 의미 |
|---|---|
| `--image`, `--role` | 사용할 ECR 이미지 URI와 실행 역할 ARN; 필수 |
| `--endpoint`, `--instance`, `--region` | 샘플 리소스의 이름·인스턴스·리전 |
| `--record` | 생성할 리소스 이름과 설정을 JSON으로 기록 |
| `--apply` | 실제 생성 또는 허용된 갱신 수행 |
| `--update` | 기존 엔드포인트가 다른 설정일 때 갱신 허용 |
| `--wait` | 엔드포인트 준비 상태까지 대기 |
| `--on-demand` | 엔드포인트를 만들지 않고 모델·설정만 준비; `--update`와 동시 사용 불가 |

새 이미지로 교체할 때는 새 태그로 4절을 다시 실행하고 이전 계획 파일을 보관합니다. 5절 배포 명령에 `--update`를 추가하면 됩니다. 이전 모델·엔드포인트 설정은 자동 삭제하지 않습니다.

Nemotron은 `--fallback-instance`를 반복해서 지정할 수 있지만, 이 예제의 기본 명령은
하나의 인스턴스 종류만 사용합니다. 대체 인스턴스를 추가하려면 해당 유형의 GPU·AMI 호환성과 계정 할당량을 먼저 확인합니다.

#### 5.1 필요할 때만 기동하는 on-demand 모드

이 옵션은 **엔드포인트 생성·삭제 방식**입니다. 대기 중에는 모델 정의와 엔드포인트 설정만 남기고, GPU 엔드포인트는 만들지 않습니다. AWS 네이티브 scale-to-zero의 Inference Component 방식과는 다릅니다.

2~4절의 인증·IAM·이미지 준비를 마친 뒤, 위의 일반 배포 명령 대신 아래 명령을 사용합니다. 기존 엔드포인트가 있으면 이 옵션은 거절됩니다. 기존 `deployment-plan.json`으로 9절의 엔드포인트·설정·모델 정리 코드를 먼저 실행하되, 다시 사용할 ECR 이미지와 IAM 역할은 유지합니다.

```bash
python deploy.py \
  --image "$IMAGE_URI" --role "$SAGEMAKER_ROLE_ARN" \
  --region "$AWS_REGION" --endpoint "$ENDPOINT" --instance "$INSTANCE_TYPE" \
  --on-demand --record deployment-plan.json

# 계획에서 deployment_mode=on-demand와 region을 확인한 뒤 준비합니다.
python deploy.py \
  --image "$IMAGE_URI" --role "$SAGEMAKER_ROLE_ARN" \
  --region "$AWS_REGION" --endpoint "$ENDPOINT" --instance "$INSTANCE_TYPE" \
  --on-demand --record deployment-plan.json --apply

export ON_DEMAND=true
export DEPLOYMENT_PLAN=deployment-plan.json
export PROVISION_TIMEOUT=3600
```

이때 `--wait`는 필요하지 않습니다. `--apply --on-demand`는 모델·설정만 만들며, 이미 존재하는 엔드포인트를 자동으로 삭제하거나 0대로 줄이지 않습니다. 이후 6절의 `stream_wav.py`를 실행하면 다음 순서로 동작합니다.

1. WAV 형식을 검사합니다. 잘못된 파일 때문에 GPU를 할당하지 않습니다.
2. 새 엔드포인트를 만들고 `InService`와 인스턴스 1대를 확인할 때까지 기다립니다.
3. 준비가 끝난 뒤 스트리밍 인증 정보를 가져와 오디오를 보냅니다.
4. 마지막 결과를 받고 SDK 연결을 닫은 뒤, 자신의 세션 태그가 붙은 엔드포인트만 삭제합니다.

모델·설정·ECR 이미지·IAM 역할은 다음 실행을 위해 남깁니다. GPU 확보와 모델 로딩에는 시간이 필요하며 기동 지연은 보장하지 않습니다. 클라이언트가 로컬 WAV를 보관하고 준비 완료 후 전송하는 방식이며, SageMaker가 실패한 초기 오디오 요청을 큐에 저장해 주는 방식은 아닙니다.

**단일 사용자 실습용**입니다. 자동 모드는 기존 엔드포인트를 빌려 쓰지 않으며, 이름이 사용 중이면 거절합니다. 강제 종료나 AWS 오류로 엔드포인트가 남은 경우 다음 명령으로 확인·정리합니다. 수동 `stop`은 같은 계획의 엔드포인트를 삭제하므로 다른 사용자가 실행 중이지 않은지 확인합니다.

```bash
python endpoint_lifecycle.py status \
  --plan "$DEPLOYMENT_PLAN" --region "$AWS_REGION"
python endpoint_lifecycle.py stop \
  --plan "$DEPLOYMENT_PLAN" --region "$AWS_REGION"
```

`NotCreated`는 이 관리 도구에서 "엔드포인트 없음"을 나타내는 표시입니다. 영구 사용 종료 시에는 9절로 남겨둔 모델·설정과 다른 실습 리소스까지 정리합니다.

AWS [네이티브 scale-to-zero](https://docs.aws.amazon.com/sagemaker/latest/dg/endpoint-auto-scaling-zero-instances.html)는 Inference Component가 전제입니다. 현재 [양방향 API 입력](https://docs.aws.amazon.com/sdk-for-python/v4/reference/clients/sagemaker-runtime-http2/operations/invoke_endpoint_with_bidirectional_stream/)에는 컴포넌트 선택 필드가 없으므로, 이 샘플은 두 기능을 함께 사용할 수 있다고 주장하지 않습니다. 공식 API 확인일은 2026-10-29이며 해당 조합의 실제 동작은 별도 검증 대상입니다.

### 6. 오디오 송수신 스니펫

SageMaker 양방향 호출에는 일반 `boto3.invoke_endpoint()` 대신 [HTTP/2 스트리밍 SDK](https://docs.aws.amazon.com/sagemaker/latest/dg/realtime-endpoints-test-endpoints.html)를 사용합니다. SDK는 이 예제가 검사한 버전으로 고정하며, 다른 앱의 의존성과 섞지 않고 위 가상환경에 설치합니다.

```bash
python -m pip install -r requirements-client.txt
```

보낼 음성을 16 kHz mono PCM16 WAV로 준비합니다. 이미 이 형식이면 변환하지 않아도 됩니다. 아래 명령은 로컬에 FFmpeg가 설치된 경우의 변환 예시입니다.

```bash
ffmpeg -i input.wav -ar 16000 -ac 1 -c:a pcm_s16le sample-16k.wav
export AUDIO_FILE=sample-16k.wav
export LANGUAGE=ko-KR
export CHUNK_MS=560
```

아래 **Python 코드 전체를 `stream_wav.py`로 저장**합니다. 기본 모드는 별도 애플리케이션 모듈 없이 실행할 수 있습니다. `ON_DEMAND=true`이면 같은 폴더에 포함된 `endpoint_lifecycle.py`도 사용합니다. 이 코드는 최대 5분짜리 WAV 한 개의 호출 검증용이며, 마이크 수집·연결 재시도·장시간 연결 교체는 포함하지 않습니다.

```python
# streaming-example
import asyncio
import json
import os
import wave

import boto3
from aws_sdk_sagemaker_runtime_http2.client import AsyncSageMakerRuntimeHTTP2Client
from aws_sdk_sagemaker_runtime_http2.config import AsyncSageMakerRuntimeHTTP2Config
from aws_sdk_sagemaker_runtime_http2.models import (
    InvokeEndpointWithBidirectionalStreamInput,
    RequestPayloadPart, RequestStreamEventPayloadPart, ResponseStreamEventPayloadPart,
)
from smithy_aws_core.identity import AWSCredentialsIdentity
from smithy_aws_core.identity.static import StaticCredentialsResolver
from smithy_http.aio.crt import AWSCRTHTTPClient, AWSCRTHTTPClientConfig
from smithy_http.interfaces import HTTPRequestConfiguration


def read_pcm(path):
    with wave.open(str(path), "rb") as audio:
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate(),
                audio.getcomptype()) != (1, 2, 16000, "NONE"):
            raise ValueError("Use uncompressed 16 kHz, mono, PCM16 WAV")
        frames = audio.getnframes()
        if not 0 < frames <= 16000 * 300:
            raise ValueError("This example accepts WAV files between 0 and 300 seconds")
        pcm = audio.readframes(frames)
        if len(pcm) != frames * 2:
            raise ValueError("Truncated WAV data")
        return pcm


async def exchange(stream, pcm, language, chunk_ms):
    ready = asyncio.Event()
    ending = False

    async def send(payload, data_type="UTF8"):
        data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        await stream.input_stream.send(RequestStreamEventPayloadPart(RequestPayloadPart(
            bytes_=data, data_type=data_type, completion_state="COMPLETE",
        )))

    async def upload():
        nonlocal ending
        await send({"type": "start", "language": language,
                    "sample_rate": 16000, "chunk_ms": chunk_ms})
        await asyncio.wait_for(ready.wait(), timeout=30)
        for offset in range(0, len(pcm), 5120):  # 160 ms per full PCM frame.
            chunk = pcm[offset:offset + 5120]
            await asyncio.sleep(len(chunk) / 32000)  # Simulated live capture.
            await send(chunk, "BINARY")
        ending = True
        await send({"type": "end"})  # Keep the stream open until "ended".

    async def download():
        _, output = await stream.await_output()
        pending = bytearray()
        async for event in output:
            if not isinstance(event, ResponseStreamEventPayloadPart):
                raise RuntimeError(getattr(getattr(event, "value", None),
                                           "message", "SageMaker stream error"))
            part = event.value
            if (part.data_type not in (None, "UTF8")
                    or part.completion_state not in ("PARTIAL", "COMPLETE")):
                raise RuntimeError("Unexpected response format")
            pending.extend(part.bytes_ or b"")
            if len(pending) > 65536:
                raise RuntimeError("Response exceeds the sample's message limit")
            if part.completion_state == "PARTIAL":
                continue  # A UTF-8 character may span multiple transport events.
            message = json.loads(pending)
            pending.clear()
            kind = message.get("type")
            if kind == "error":
                raise RuntimeError(message.get("message", "Model error"))
            if kind == "ready":
                ready.set()
            elif kind in ("partial", "final"):
                print(json.dumps(message, ensure_ascii=False), flush=True)
            elif kind == "ended":
                if not ending:
                    raise RuntimeError("Model ended before all audio was sent")
                return
        raise RuntimeError("Response stream closed before ended")

    # A failure in either direction cancels the other task.
    async with asyncio.timeout(len(pcm) / 32000 + 90):
        async with asyncio.TaskGroup() as tasks:
            tasks.create_task(upload())
            tasks.create_task(download())
        await stream.input_stream.close()


async def main(pcm):
    region, endpoint = os.environ["AWS_REGION"], os.environ["ENDPOINT"]
    language = os.environ.get("LANGUAGE", "ko-KR")
    chunk_ms = int(os.environ.get("CHUNK_MS", "560"))
    credentials = boto3.Session(region_name=region).get_credentials()
    if credentials is None:
        raise RuntimeError("Configure AWS credentials or AWS_PROFILE first")
    frozen = credentials.get_frozen_credentials()
    identity = AWSCredentialsIdentity(
        access_key_id=frozen.access_key, secret_access_key=frozen.secret_key,
        session_token=frozen.token,
    )
    transport = AWSCRTHTTPClient(client_config=AWSCRTHTTPClientConfig(force_http_2=True))
    client = stream = None
    try:
        config = await AsyncSageMakerRuntimeHTTP2Config.resolve(
            region=region,
            endpoint_uri=f"https://runtime.sagemaker.{region}.amazonaws.com:8443",
            transport=transport,
            aws_credentials_identity_resolver=StaticCredentialsResolver(identity),
            max_attempts=1,
            http_request_config=HTTPRequestConfiguration(read_timeout=30),
        )
        client = AsyncSageMakerRuntimeHTTP2Client(config=config)
        stream = await asyncio.wait_for(client.invoke_endpoint_with_bidirectional_stream(
            InvokeEndpointWithBidirectionalStreamInput(endpoint_name=endpoint),
        ), timeout=30)
        await exchange(stream, pcm, language, chunk_ms)
    finally:
        for resource in (stream, client, transport):
            if resource is not None:
                try:
                    await asyncio.wait_for(resource.close(), timeout=2)
                except Exception:
                    pass


def run():
    # Reject invalid input before allocating a GPU.
    pcm = read_pcm(os.environ.get("AUDIO_FILE", "sample-16k.wav"))
    if os.environ.get("ON_DEMAND", "false").lower() == "true":
        from endpoint_lifecycle import EndpointLifecycle
        lifecycle = EndpointLifecycle.from_file(
            os.environ.get("DEPLOYMENT_PLAN", "deployment-plan.json"),
            os.environ["AWS_REGION"],
            expected_endpoint=os.environ["ENDPOINT"],
            timeout=float(os.environ.get("PROVISION_TIMEOUT", "3600")),
        )
        # Wait before resolving streaming credentials; release after SDK closure.
        with lifecycle.session():
            asyncio.run(main(pcm))
    else:
        asyncio.run(main(pcm))


if __name__ == "__main__":
    run()
```

배포한 엔드포인트와 같은 리전이 현재 셸에 설정되어 있는지 확인한 뒤 실행합니다.

```bash
python stream_wav.py
```

출력 형식 예시는 다음과 같습니다. 실제 인식 문장은 입력 오디오에 따라 달라집니다.

```jsonl
{"type": "partial", "utterance_id": 1, "text": "회의를 시작", "language": "ko-KR"}
{"type": "final", "utterance_id": 1, "text": "회의를 시작합니다.", "language": "ko-KR"}
```

`partial`은 같은 발화의 이전 가설 전체를 교체합니다. `final`만 확정 문장으로 누적합니다. 무음 입력에는 자막이 나오지 않을 수 있습니다.

### 7. 스트리밍 규약과 코드 수정 지점

클라이언트는 SageMaker에 HTTP/2 이벤트 스트림을 열고, SageMaker는 컨테이너의 WebSocket `/invocations-bidirectional-stream`으로 전달합니다. 컨테이너는 8080 포트와 `com.amazonaws.sagemaker.capabilities.bidirectional-streaming=true` 라벨을 사용합니다. 이는 [SageMaker 사용자 정의 컨테이너 계약](https://docs.aws.amazon.com/sagemaker/latest/dg/your-algorithms-inference-code.html)에 따른 설정입니다.

| 방향 | 메시지 | 의미 |
|---|---|---|
| 클라이언트 → 서버 | `{"type":"start","language":"ko-KR","sample_rate":16000,"chunk_ms":560}` | 세션 시작; UTF8 |
| 서버 → 클라이언트 | `{"type":"ready"}` | 오디오 전송 가능 |
| 클라이언트 → 서버 | WAV 헤더를 제외한 PCM16 바이트 | BINARY; 작은 청크로 전송 |
| 서버 → 클라이언트 | `partial` / `final` | 발화별 부분 / 확정 자막 |
| 클라이언트 → 서버 | `{"type":"end"}` | 남은 오디오 확정 요청 |
| 서버 → 클라이언트 | 마지막 `final` 후 `{"type":"ended"}` | 처리 종료; 자막 없는 입력은 `ended`만 가능 |
| 서버 → 클라이언트 | `{"type":"error","message":"..."}` | 명시적 처리 오류 |

`start`·`ready`·`partial`·`final`·`end`·`ended`는 **이 샘플의 애플리케이션 규약**이며 모든 SageMaker 모델의 공통 메시지 형식은 아닙니다. 응답이 여러 SDK 이벤트로 나뉠 수 있어 스니펫은 `CompletionState=COMPLETE`까지 모은 뒤 UTF-8 JSON을 해석합니다.

확정 시점은 `engine.py`와 `endpoint_policy.py`, 모델 처리 방식은 `model_runtime.py`에서 변경합니다. 무음·발화 길이 판정과 전송 청크 간격은 별개의 설정입니다.

### 8. 점검과 문제 해결

| 증상 | 확인할 곳 |
|---|---|
| `AccessDenied`, 역할 전달 실패 | 배포 사용자의 `iam:PassRole`, 실행 역할의 신뢰 정책 및 S3/ECR 접근 권한 |
| 새 역할을 만든 직후 실행 역할 오류 | IAM 정책 전파 후 동일한 계획으로 재시도 |
| 인스턴스 할당량·용량 오류 | 해당 리전의 SageMaker 실시간 엔드포인트 GPU 할당량과 선택한 인스턴스 |
| 모델 다운로드 실패 | 계획의 S3 URI, 실행 역할의 아티팩트 접두사 권한, 모델 아티팩트 존재 여부 |
| CUDA·드라이버 오류 | 원본 Docker 기반 이미지와 `InferenceAmiVersion` 조합을 유지했는지 확인 |
| 클라이언트 연결 시간 초과 | 실행 환경에서 SageMaker Runtime의 TLS 포트 8443 접속 가능 여부와 엔드포인트 상태 |
| `No module named ...` | `.venv` 활성화 및 `requirements-client.txt` 설치 여부 |
| 이상한 자막·오디오 형식 오류 | 16 kHz mono PCM16 WAV인지, WAV 헤더를 전송하지 않았는지 확인 |

엔드포인트 로그는 [CloudWatch Logs](https://docs.aws.amazon.com/sagemaker/latest/dg/logging-cloudwatch.html)에서 확인할 수 있습니다.

```bash
aws logs tail "/aws/sagemaker/Endpoints/${ENDPOINT}" \
  --region "$AWS_REGION" --since 10m
```

배포 없이 README 스니펫의 파일 입력·메시지 처리를 검사하려면 다음 명령을 실행합니다. 테스트는 AWS 호출이나 모델 다운로드를 수행하지 않습니다.

```bash
python -m pip install -r requirements-test.txt
python -m pytest -q
```

**검증 범위:** 이 배포 묶음은 Python 구문, 독립 실행 경로, 배포 계획과 README 송수신 규약을 로컬에서 검사했습니다. 패키징 과정에서 대형 GPU 이미지를 새로 빌드하거나, 실제 SageMaker 엔드포인트를 생성·호출하지 않았습니다. 현재 계정의 IAM·GPU 할당량·리전 용량과 실제 음성 인식은 배포 후 확인해야 합니다.

### 9. 실습 리소스 정리

[엔드포인트 삭제](https://docs.aws.amazon.com/sagemaker/latest/APIReference/API_DeleteEndpoint.html)는 컴퓨팅 리소스를 정리하지만 모델 정의와 엔드포인트 설정을 자동 삭제하지 않습니다. 아래 코드는 **이 디렉터리의 `deployment-plan.json`에 기록된 리소스만** 대상으로 삼고, 엔드포인트가 다른 설정으로 바뀌었으면 중단합니다.

```bash
python - <<'PY'
import json
import os
from pathlib import Path
import boto3
from botocore.exceptions import ClientError

plan = json.loads(Path("deployment-plan.json").read_text())
endpoint = plan["endpoint"]["EndpointName"]
config = plan["endpoint_config"]["EndpointConfigName"]
model = plan["model"]["ModelName"]
if endpoint != os.environ["ENDPOINT"] or not endpoint.startswith("sample-nemotron-streaming"):
    raise ValueError("Plan does not match this sample endpoint")
sm = boto3.client("sagemaker", region_name=os.environ["AWS_REGION"])
try:
    current = sm.describe_endpoint(EndpointName=endpoint)
except ClientError as error:
    missing = error.response["Error"]["Code"] in ("ValidationException", "ResourceNotFound", "ResourceNotFoundException")
    if not missing or not any(word in str(error).lower() for word in ("could not find", "not found", "does not exist")):
        raise
else:
    if current["EndpointConfigName"] != config:
        raise ValueError("Endpoint changed; inspect the current configuration before deleting")
    sm.delete_endpoint(EndpointName=endpoint)
    sm.get_waiter("endpoint_deleted").wait(
        EndpointName=endpoint, WaiterConfig={"Delay": 15, "MaxAttempts": 80},
    )
sm.delete_endpoint_config(EndpointConfigName=config)
sm.delete_model(ModelName=model)
print("Deleted the endpoint, endpoint configuration, and model recorded in the plan.")
PY
```

이미지·로그·IAM 역할도 이 실습 전용으로 만들었고 더 이상 사용하지 않을 때 삭제합니다. 기존 역할이나 다른 엔드포인트가 공유하는 저장소는 이 명령의 대상으로 지정하지 않습니다.

```bash
aws ecr delete-repository \
  --region "$AWS_REGION" --repository-name "$ECR_REPOSITORY" --force
aws logs delete-log-group \
  --region "$AWS_REGION" --log-group-name "/aws/sagemaker/Endpoints/${ENDPOINT}"
```

SageMaker는 엔드포인트 삭제 후에도 수분간 비동기 정리를 수행할 수 있습니다. [AWS 삭제 안내](https://docs.aws.amazon.com/sagemaker/latest/APIReference/API_DeleteEndpoint.html)에 따라 실행 역할의 권한을 먼저 제거하지 말고, 정리 완료를 확인한 뒤 역할을 마지막으로 삭제합니다.

```bash
aws iam delete-role-policy --role-name "$ROLE_NAME" --policy-name sample-inference
aws iam delete-role --role-name "$ROLE_NAME"
```

업데이트 이전 버전의 모델·설정은 보관한 계획 파일을 기준으로 별도로 정리합니다. 공유 원본인 JumpStart S3 모델 아티팩트는 삭제하지 않습니다.

### References

- [CreateModel: 이미지·모델 아티팩트·실행 역할](https://docs.aws.amazon.com/sagemaker/latest/APIReference/API_CreateModel.html)
- [SageMaker 실행 역할 권한](https://docs.aws.amazon.com/sagemaker/latest/dg/sagemaker-roles.html)
- [JumpStart 모델 배포](https://docs.aws.amazon.com/sagemaker/latest/dg/jumpstart-deploy.html)
- [ECR 이미지 업로드](https://docs.aws.amazon.com/AmazonECR/latest/userguide/docker-push-ecr-image.html)
- [SageMaker 실시간 엔드포인트 호출](https://docs.aws.amazon.com/sagemaker/latest/dg/realtime-endpoints-test-endpoints.html)
- [사용자 정의 추론 컨테이너 계약](https://docs.aws.amazon.com/sagemaker/latest/dg/your-algorithms-inference-code.html)
- [Nemotron 3.5 ASR 0.6B 모델 페이지](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b)
