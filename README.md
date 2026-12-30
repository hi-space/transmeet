# TransMeet

글로벌 미팅에서 영어가 들릴 때, 바로 한글 자막이 뜨고 — 내가 한글로 입력하면, 영어 음성이 나간다.

TransMeet은 **실시간 음성 번역 웹앱**입니다. 영어 화자의 발화를 Whisper/Transcribe로 인식하고, Bedrock Claude로 즉시 한글 번역을 스트리밍합니다. 반대로 한글 텍스트를 입력하면 Polly가 자연스러운 영어 음성으로 변환해줍니다. 대화 내용을 AI로 요약하며, 모든 회의 기록을 저장합니다.

브라우저만 열면 됩니다. PWA로 모바일에서도 설치 없이 사용할 수 있습니다.

iPhone용 Xcode 프로젝트도 제공합니다. 기존 웹 화면과 계정을 사용하며 녹음 파일은 기기에 저장합니다. [iOS 앱 실행과 검증](ios/README.md)

처음 사용한다면 [사용 가이드](https://archive.hi-yoo.com/transmeet/guide/)부터 열어 보세요. 메뉴마다 어떤 버튼을 누르는지 스크린샷과 함께 설명하고, 설정 항목도 하나씩 다룹니다. 인터넷 없이 읽을 파일 하나짜리 버전은 [`public/guide/index.html`](public/guide/index.html)에 있습니다. 두 가이드를 만드는 방법은 [사용 가이드와 공유 문서](#사용-가이드와-공유-문서)를 참고하세요.

### 주요 시나리오

- 🎙️ 영어 회의 참석 → 실시간 한글 자막으로 내용 파악
- ✍️ 한글로 의견 입력 → 영어 음성으로 회의에 참여
- 📋 회의 종료 → AI 요약으로 핵심 내용 정리
- 🔄 빠른 번역 팝업 → 회의 중 즉석으로 단어/문장 번역

### 영업 미팅에서 바로 답하기

**설정 → 녹음·번역 → 실시간 미팅 어시스턴트**를 켜면 대화 탭 아래에 답변란이 나타납니다(기본값 꺼짐). 답변란에서 상대방의 최근 발언에 맞는 한국어 답변 후보를 누르면 바로 읽을 영어 문장이 표시됩니다. 직접 한국어를 쓰면 영어로 번역합니다. 번역은 서버가 하고, 기기 번역을 켜면 이 기기에서 쓰는 대로 번역합니다. 이때 복사 옆 AI 버튼을 누르면 그 문장만 서버 AI로 다시 번역합니다. 답변 후보는 글을 쓰는 중에도 계속 보입니다. 답변 후보가 필요 없으면 입력칸 옆 **제안** 스위치를 끕니다. 영어 문장은 직접 수정하거나 복사할 수 있습니다.

실시간 미팅 어시스턴트를 켜면 바로 아래에 **어시스턴트 기기 번역** 스위치가 나옵니다. 답변란에 쓴 한국어에만 적용되며, 회의 자막과 빠른 번역은 항상 서버가 번역합니다. 기본 모델은 입력하는 대로 번역하는 **Mozilla 언어팩**(약 37MB)이고, 모델을 고른 뒤 **받아서 사용**을 누르면 이 기기에 저장합니다. PC용 Chrome(138 이상)과 Edge(148 이상)에서는 **Chrome 내장 번역**도 고를 수 있습니다. 언어팩만큼 빠르고 더 자연스러우며, 언어팩은 브라우저가 받아 관리합니다. 카카오 Kanana-2-o-1.3B(약 946MB)처럼 문장마다 몇 초가 걸리는 모델을 고르면, 그동안 언어팩 번역을 먼저 보여 주고 끝나면 바꿉니다. LFM2 한↔영도 선택할 수 있으며, 데스크톱 Chrome과 Android에서는 Google TranslateGemma 4B도 지원합니다. **저장된 모델 사용**으로 모델을 전환하고 **모델 삭제**로 저장 공간을 비울 수 있습니다. 음성 인식과 답변 제안에는 서버 연결이 필요합니다.

Powered by Kanana. 기기 번역은 wllama로 실행합니다. Kanana에는 Kanana Open License Agreement와 카카오의 책임 있는 AI 이용 지침이 적용됩니다. LFM2는 Liquid AI의 모델을 gyung이 한↔영 번역용으로 추가 학습한 버전입니다. [카카오 Kanana](https://huggingface.co/kakaocorp/kanana-2-o-1.3b) · [Kanana 이용 조건](public/guide/local-translation/kanana/LICENSE.txt) · [LFM2 한↔영 모델](https://huggingface.co/gyung/lfm2-1.2b-koen-mt-v6.4-merged) · [Google TranslateGemma](https://huggingface.co/google/translategemma-4b-it)


## Features

- **STT 엔진 선택** — Whisper large-v3-turbo / Amazon Transcribe / Qwen3-ASR / Nemotron 3.5 ([한국어·영어 비교·설정 가이드](docs/stt-models.md)). Qwen과 Nemotron은 모델 복제본을 각각 1개 유지해 재기동 대기를 줄입니다.
- **Transcribe 언어 토글** — 영어/한글 전환 가능 (Transcribe 모드)
- **실시간 번역** — 영어 ↔ 한글 양방향 번역 (Bedrock Haiku 5.5 / GPT-6 Luna 선택)
- **스트리밍 번역** — 번역 진행 중 부분 텍스트 실시간 표시
- **화자 표시** — 발언은 녹음을 시작한 화자로 기록합니다. 자동 화자 분리는 실제 회의에서 문장을 쪼개고 화자를 섞어서 쓰지 않습니다
- **대화 요약** — 자세하게 / Amazon 미팅록 / 의사결정 기록 / 공유·보고용 선택, 자동·수동 생성
- **빠른 번역** — 글로벌 팝업으로 한→영 즉석 번역 + 번역 히스토리 관리
- **한→영 TTS** — 한글 입력 → 영어 음성 출력 (Polly Generative/Neural/Standard)
- **회의 기록** — 생성, 조회, 삭제 + 자동 제목 생성(회의 전체를 읽고 핵심 안건으로 짓습니다. 제목에 `[고객이나 팀 이름]`만 적어 두면 그 뒤에 안건을 붙입니다)
- **태그와 지난 회의** — `회의 정보` 탭에서 그룹(고객·팀·프로젝트)과 태그를 답니다. 그룹을 고르면 그 그룹에서 지난번에 나눈 주제와 결정을 바로 보여 줍니다
- **지난 회의에 질문** — 회의 보관함 검색창에 질문을 쓰고 **질문하기**를 누르면 지난 회의의 발언과 결정에서 답을 찾아 근거 번호와 함께 보여 줍니다. "11월에"처럼 기간을 적거나 그룹·태그·기간을 고르면 그 회의 안에서만 찾습니다
- **그룹 추천** — 그룹이 없는 회의가 기존 그룹에 속하는 것이 분명하면 이유와 함께 추천합니다. **태그 편집** 창에서 한 건씩, **태그 관리 → 그룹 추천 받기**에서 한꺼번에 고릅니다. 자동으로 붙이지는 않습니다
- **태그가 되는 이름** — AI는 고객사·협력사, 이름 있는 행사, 큰 주제를 태그로 답니다. 제목 앞의 `[Meeting]`·`[확정]`·`[AWS]` 같은 말머리는 그룹이나 태그로 쓰지 않습니다
- **회의 한 줄 요약** — 제목 아래에 회의 전체의 핵심·결론 표시. 새 대화 20개마다 갱신하며, 제목 및 상세 자동 요약 설정과 별도로 동작
- **설정 패널** — 오디오 소스, STT 프로바이더, 번역 타이밍, Polly 엔진 등 커스터마이징
- **인증** — AWS Cognito 기반 관리자 초대제 로그인, 비밀번호 변경·복구 (선택)
- **테마 설정** — 시스템/라이트/다크, 오렌지 등 포인트 색상 6종, 글꼴 4종, 화면·말풍선 크기와 줄 간격 조절
- **PWA** — 모바일 설치 가능, 오프라인 UI 지원

## Tech Stack

- **Frontend:** Next.js 15 (App Router, Static Export, PWA)
- **STT:** AWS SageMaker (Whisper large-v3-turbo, Qwen3-ASR-1.7B, Nemotron 3.5 ASR 0.6B) / Amazon Transcribe
- **Translation/Summary:** AWS Bedrock — 번역 Claude Haiku 5.5(또는 GPT-6 Luna), 메모 Q&A Claude Sonnet 5.5, 요약·회의 페이지 Claude Opus 5.5(폴백 Opus 5). 모두 `global.` 추론 프로필
- **Meeting Page Agent:** LangGraph + Amazon Bedrock AgentCore Runtime
- **TTS:** AWS Polly (Generative / Neural / Standard)
- **WebSocket:** ECS Fargate + ALB + CloudFront
- **Database:** AWS DynamoDB (회의·대화·페이지·요약 양식 테이블 분리)
- **Auth:** AWS Cognito
- **Hosting:** AWS S3 + CloudFront
- **IaC:** AWS CDK (TypeScript)

## Getting Started

```bash
# Install dependencies
npm install

# Copy environment variables
cp .env.example .env.local

# Run development server
npm run dev

# Build for production
npm run build

# Lint & format
npm run lint
npm run format
```

### 테마 변경

상단의 **설정 → 화면**에서 색상, 글꼴, 화면 크기(90–105%), 말풍선 글자 크기와 본문 줄 간격을 바꿀 수 있습니다. 포인트 색상으로 **오렌지**를 선택하면 버튼, 선택 표시, 요약 제목 등이 함께 바뀝니다.

변경사항은 즉시 적용되며 브라우저에 저장됩니다. 헤더의 라이트/다크 전환도 같은 설정을 사용합니다. **테마 초기화**는 화면 관련 설정만 되돌리며 음성·번역 설정은 유지합니다.

테마·번역 모델 저장값 검증과 초기 화면 적용 테스트는 Node.js 22.6 이상에서 `npm run test:settings`로 실행합니다.

### 번역 모델

**설정 → 녹음·번역**에서 두 모델을 선택할 수 있습니다. 클라우드 번역과 답변 제안의 기본값은 GPT-6 Luna입니다.

- **Haiku 5.5:** `global.anthropic.claude-haiku-5-5`
- **GPT-6 Luna:** `global.openai.gpt-6-luna`

회의 화면의 답변 입력칸(한국어로 쓰면 영어로 번역)은 기기 번역을 껐을 때 더 빠른 `openai.gpt-oss-120b-1:0`(us-east-1, priority)을 쓰고, 실패하거나 1.5초 안에 첫 글자가 없으면 위에서 고른 모델로 넘어갑니다. 입력칸의 **AI로 다시 번역** 버튼은 항상 위에서 고른 모델을 씁니다. 빠른 모델은 `FAST_TRANSLATION_MODEL_ID`로 바꿉니다.

두 모델 모두 Bedrock 글로벌 추론 프로필을 사용합니다. 이전 Nova 모델 선택은 GPT-6 Luna로 정리됩니다. 프로필·호출 검증 기록은 [번역 모델 검증](docs/translation-models.md)을 참고하세요.

### 요약 방식

요약 패널 상단의 **요약 방식**에서 회의별로 선택합니다. 기본값은 **자세하게**이며, 기존 상세 회의록 구성과 자동 요약 시점은 그대로 유지됩니다.

| 방식 | 구성 |
|---|---|
| 자세하게 (기본) | 한눈에 보기, 회의 요약, 논의 흐름, 결정, 액션 아이템, 미결 사항 |
| Amazon 미팅록 | 요약(BLUF), 고객 요구, 주요 논의, 결정, 액션 아이템(Owner/Due), 리스크·미결 |
| 의사결정 기록 | 결정별 맥락·검토한 대안·선택 이유·트레이드오프·재검토 조건, 보류된 결정, 결정에 따른 할 일 |
| 공유·보고용 | 서술형 보고문: 요약, 배경, 결정 사항, 향후 일정 |

선택은 회의에 저장되며, 바꾸는 즉시 요약을 다시 생성하지는 않습니다. **요약 생성/새로 생성**, 자동 요약, 회의 종료 시 요약과 메일에 같은 선택이 적용됩니다. 다른 방식으로 다시 생성할 때도 원본 대화를 사용합니다. 기존 요약에는 실제 생성된 방식이 표시됩니다. 한 줄 요약과 별도 회의 페이지는 이 선택의 영향을 받지 않습니다.

프롬프트는 `backend/app/summary_styles.json`에 정의하며 WebSocket과 REST 경로가 함께 사용합니다. 검증은 `npm run test:summary`와 `cd backend && python -m pytest`로 실행합니다.

## Project Structure

```
src/
  app/
    layout.tsx                  # Root layout (PWA metadata, theme)
    page.tsx                    # Main page (상태 관리, WebSocket, 오디오 처리)
    globals.css                 # Global styles + Tailwind
  components/
    Header.tsx                  # 상단바 (녹음 상태, 테마 토글, 빠른 번역/요약 토글)
    VoiceArea.tsx               # 음성 입력 메시지 표시 (화자별 트랜스크립트 카드)
    NotesArea.tsx               # 메모 목록 — 그때 나온 말, 수정·삭제
    NotesComposer.tsx           # 메모 패널 하단 입력·전송
    ControlPanel.tsx            # 플로팅 녹음 버튼 및 종료·다운로드 메뉴
    MeetingSidebar.tsx          # 회의 목록 & 생성
    SummaryPanel.tsx            # 요약 표시 (Markdown 렌더링 + 복사 + 글자 크기 조절)
    QuickTranslatePopup.tsx     # 글로벌 빠른 번역 팝업 (스트리밍 + 히스토리)
    SettingsPanel.tsx           # 앱 설정 패널
    SttStatusPanel.tsx          # STT 엔진 준비 상태·엔진 준비 버튼
    EmailNotifySetting.tsx      # 회의 종료 메일 수신 설정·인증
    SummaryTemplateSettings.tsx # 내 요약 양식 관리
    MeetingPagePanel.tsx        # 회의 페이지 생성·미리보기·공유
    AuthScreen.tsx              # 초대 계정 로그인·최초 비밀번호 설정
    PasswordResetForm.tsx       # 이메일 인증 코드로 비밀번호 복구
    AccountSettings.tsx         # 계정 이메일 인증·비밀번호 변경
    MobileTabBar.tsx            # 모바일 탭 네비게이션
    ThemeProvider.tsx           # 테마 상태·저장·시스템 모드 동기화
    ThemeSettings.tsx           # 색상·글꼴·크기 설정 및 미리보기
  hooks/
    useWebSocket.ts             # WebSocket 연결 관리 (재연결, keepalive)
    useAudioCapture.ts          # 오디오 캡처 (마이크/시스템/둘 다)
    useSettings.ts              # localStorage 기반 설정 관리
    useQuickTranslateHistory.ts # 빠른 번역 히스토리 (로그인한 계정의 기록만 표시·저장)
    useSummaryResize.ts         # 요약 패널 리사이즈 핸들러
    usePanelResize.ts           # 좌우 패널 드래그·키보드 너비 조절 및 저장
  lib/
    api.ts                      # REST API 클라이언트
    websocket.ts                # WebSocket 메시지 타입 정의
    cognito.ts                  # Cognito 인증 유틸리티
    quickTranslateHistory.ts    # 빠른 번역 기록 저장 (계정별, 계정이 바뀌면 삭제)
    theme.ts                    # 테마 기본값·검증·첫 화면 초기화
  context/
    AuthContext.tsx              # 인증 상태 Context
  types/
    meeting.ts                  # Message, Meeting, SpeakerRole 타입
backend/
  app/
    main.py                     # FastAPI 앱 엔트리포인트
    auth.py                     # Cognito ID 토큰 검증 (WebSocket 첫 메시지 인증)
    ws_handler.py               # WebSocket 오디오 파이프라인
    models.py                   # Pydantic 메시지 모델
    config.py                   # 환경 설정
    aws_clients.py              # AWS SDK 컨텍스트 매니저
    message_store.py            # 회의 대화 읽기/쓰기 (transmeet-messages)
    summary_prompt.py           # 요약 프롬프트 (summary_styles.json 공유)
    page_agent.py               # 회의 페이지 에이전트 Runtime 호출·중계
    mailer.py                   # 회의 종료 메일
  Dockerfile                    # Python 3.12 컨테이너
  requirements.txt              # Python 의존성 (테스트용은 requirements-dev.txt)
agent/                          # 회의 페이지 에이전트 (아래 섹션 참고)
infra/                          # AWS CDK
worker/                         # 서비스 워커 추가 코드 (개인 데이터 요청은 캐시하지 않음)
docs/
  spec.md                       # 초기 기획서
  design/                       # 테마·로고 시안과 화면 미리보기 이미지
  guide/                        # 온라인 사용 가이드 + 캡처·업로드 스크립트
  user-guide/                   # 오프라인 가이드 생성기 (→ public/guide)
benchmarks/                     # STT 비교 결과
public/
  manifest.json                 # PWA manifest
  icons/                        # App icons
  guide/index.html              # 오프라인 사용 가이드 (생성물)
```

## 보안과 개인정보

회의 내용은 로그인한 본인만 볼 수 있습니다. 회의·대화·요약·양식·Notion 연결은 모두 Cognito 사용자 ID(`sub`)로 소유자를 확인합니다.

- **인증**: REST API의 모든 경로에 Cognito authorizer가 붙습니다. WebSocket은 첫 메시지로 ID 토큰을 검증하고(`backend/app/auth.py`), 실패하면 4401로 닫습니다. 공개 회원가입은 막혀 있습니다.
- **로그**: 백엔드·Lambda·페이지 에이전트는 발언 원문과 번역문을 로그에 남기지 않고 글자 수만 기록합니다.
- **캐시**: API 응답, 회의 페이지(`/p/*`), 오디오 다운로드 링크는 `Cache-Control: private, no-store`로 내려갑니다. 서비스 워커는 인증 헤더가 있는 요청, 서명된 URL, 회의 페이지를 캐시하지 않고, 업데이트될 때 예전에 저장한 것을 지웁니다(`worker/privateRequests.mjs`).
- **같은 브라우저의 다른 계정**: 빠른 번역 기록과 보관함 캐시는 계정별로 저장하며, 로그아웃하거나 다른 계정으로 로그인하면 지웁니다.
- **회의 페이지**: 발행 전에 허용 목록 검증기가 스크립트·이벤트 핸들러·위험한 링크를 거르고, CloudFront가 `sandbox` CSP를 붙여 스크립트 실행을 막습니다. 주소는 추측할 수 없는 무작위 ID를 포함하지만, 링크를 아는 사람은 누구나 볼 수 있습니다.
- **Notion 토큰**: KMS로 암호화해 저장하고 `transmeet-notion` Lambda만 복호화합니다.

검증: `node --experimental-strip-types --experimental-default-type=module --test tests/privateStorage.test.mjs`

## 연결이 끊겨도 녹음 유지

녹음 중 서버와 연결이 끊기면 상단에 **받아쓰기 멈춤**이 표시되고, 그동안의 녹음은 브라우저 메모리에 최대 30분까지 보관합니다. 다시 연결되면 자동으로 보내며, Transcribe 배치로 받아 적어 말한 시각 위치에 넣습니다. 녹음 파일에도 포함됩니다. 보관 중에 탭을 닫으면 그 구간은 사라집니다.

- 녹음 조각에는 순번(`audioStream`, `audioSeq`)이 붙습니다. `pong`으로 확인되지 않은 조각은 `recoverAudio`로 다시 보내고, 서버는 이미 받은 순번을 거릅니다 (`src/lib/audioBacklog.ts`, `backend/app/recovery.py`).
- Transcribe가 한 문장을 30초 넘게 확정하지 않으면 세션을 바꿔 확정시킵니다. 연결이나 세션이 끝날 때 남은 미확정 문장도 저장합니다.
- 검증: `cd backend && python -m pytest tests/test_recording_resilience.py`, `python3 tests/recording_resilience_browser.py`

## 회의록 내보내기

**회의 정보** 하단의 **회의록 내보내기**에서 요약과 회의 페이지를 Markdown 파일 하나로 저장합니다. **대화 전체**를 켜면 발언도 들어갑니다. Chrome·Edge에서는 저장할 폴더를 고를 수 있고, 다른 브라우저에서는 다운로드 폴더에 저장됩니다.

### Notion 일정으로 회의 요약 채우기

**설정 > Notion 연결**에서 TransMeet이 접근할 일정표나 업무 노트를 허용합니다. 녹음을 시작하면 회의 제목 아래에 조회 상태와 연결된 일정이 표시됩니다. 그 줄을 누르면 **회의 정보** 탭에서 일정 시간·참석 예정자·초대 내용을 볼 수 있고, 여러 후보가 있으면 원본을 열어 확인할 수 있습니다.

지난 회의의 **회의 정보 → Notion 일정**에서 **일정 찾기**를 누르면 저장된 녹음 구간을 기준으로 후보를 조회합니다. 녹음 구간이 없는 기록에는 첫 발언 시각을 사용합니다. 후보 목록에서 일정을 고르면 원본 페이지에서 참석 예정자와 초대 내용을 읽습니다. 후보를 찾거나 선택한 일정을 연결하는 동안에는 진행 막대가 표시됩니다. **페이지 제목·링크로 찾기**로 직접 연결할 수도 있습니다. 날짜별 노트에 일정이 여러 개면 해당 시간 블록을 선택하세요.

### Notion에 저장

**회의 정보** 하단의 **Notion에 저장**에서 이 회의의 저장 위치와 포함할 내용을 확인합니다. 녹음 버튼 옆의 **회의록 내보내기**에서도 파일과 Notion 저장을 모두 열 수 있습니다.

1. **설정 > Notion 연결**이나 내보내기 창에서 **Notion 연결하기**를 누르고, Notion 창에서 TransMeet이 쓸 페이지를 고릅니다. iOS 홈 화면 앱은 Safari에서 한 번 연결하면 됩니다.
2. 연결된 회의 일정이 있으면 그 페이지가 저장 위치로 표시됩니다. 날짜별 노트에 연결된 회의는 해당 시간 블록을 기준으로 저장합니다. 연결된 일정이 없으면 이 회의의 저장 위치를 선택합니다. **바꾸기**에서 다른 페이지를 지정할 수 있습니다. 페이지 옆 화살표로 하위 페이지나 토글을 여러 단계 열 수 있습니다. 데이터베이스 안에서는 데이터 소스를 열어 회의 페이지를 고릅니다. 선택한 위치는 이 회의를 다시 열 때 복원됩니다. 링크로 지정하면 페이지는 맨 아래, 토글·목록 블록은 그 안, 다른 블록은 바로 뒤에 들어갑니다.

회의마다 구분선과 제목(`2026-12-23 주간 회의`) 아래에 요약과 회의 페이지를 펼쳐 넣고, 대화 전체만 토글로 접습니다. 회의 하나를 토글로 접어 넣거나 새 하위 페이지로 만들 수도 있습니다. 같은 회의를 다시 저장할 때는 새로 추가하거나 이전에 저장한 것을 교체합니다. 교체하면 이전에 저장한 블록만 Notion 휴지통으로 가고, 그 사이에 새로 적은 줄은 남습니다. 토글이나 하위 페이지로 저장했다면 그 안의 메모도 함께 휴지통으로 갑니다. 회의 페이지의 그림은 제목과 설명만 옮깁니다.

일정 페이지 대신 테이블에 쌓으려면 **설정 > 계정·연결 > 기본 저장 위치**에서 테이블을 고릅니다. 회의마다 행을 하나 만들어 제목과 날짜 칸을 채우고, 내용은 행 안에 씁니다. 다른 칸은 건드리지 않습니다. 요약을 다시 만들면 같은 행의 요약만 바꾸고, 회의록을 더 저장하면 그 행에 이어 씁니다. 자동 저장을 켜면 일정이 연결되지 않은 회의도 저장됩니다. 이 테이블은 회의 일정을 찾을 때 제외합니다.

팝업 연결을 쓰려면 [Notion 개발자 페이지](https://app.notion.com/developers/connections)에서 OAuth 연결을 한 번 등록합니다. Redirect URI는 `https://<앱 주소>/noprecache/notion-callback.html`(사용자 도메인과 CloudFront 기본 도메인 둘 다)이고, 권한은 콘텐츠 읽기·업데이트·삽입입니다. 발급된 값은 SSM 파라미터 `/transmeet/notion/client-id`(String)와 `/transmeet/notion/client-secret`(SecureString)에 넣습니다. 등록하지 않으면 [개인 토큰](https://www.notion.so/developers/tokens)을 직접 넣는 방식만 보입니다.

토큰은 KMS로 암호화해 `transmeet-notion` 테이블에 두고 `transmeet-notion` Lambda만 복호화합니다. Notion 요청 제한 때문에 쓰기는 이 Lambda가 비동기로 이어서 합니다. 변환·분할 규칙은 `infra/lambda/notion/`에, 테스트는 `tests/notionExport.test.mjs`(먼저 `cd infra && npm ci`)와 `tests/notion_export_browser.py`에 있습니다.

## 회의 종료 메일

설정에서 **회의 종료 시 메일로 받기**를 켜면 필요한 이메일 인증이 시작됩니다.

1. 계정 이메일이 아직 확인되지 않았다면, 메일로 받은 **6자리 인증 코드**를 설정 화면에 입력합니다.
2. 계정 확인이 끝나면 **수신 인증 메일**을 자동으로 보냅니다. 해당 메일의 링크를 한 번 눌러 주세요.
3. 설정으로 돌아오면 **인증 완료**로 갱신됩니다. 필요하면 **인증 상태 확인**을 누를 수 있습니다.

이미 인증된 단계는 건너뜁니다. 코드가 만료되었거나 메일이 도착하지 않으면 설정 안에서 다시 받을 수 있습니다. 인증 대기 중에는 메일이 발송되지 않으며, 옵션은 기본적으로 꺼져 있습니다.

메일의 요약 표는 HTML 표로 표시합니다. 발송 시점에 회의 페이지가 이미 발행되어 있으면 **회의 페이지 보기** 링크도 함께 보냅니다. 페이지가 생성 중이거나 아직 없으면 요약과 기존 미팅 화면 링크를 먼저 보내며, 페이지 생성을 기다리느라 메일을 지연하지 않습니다.

AWS에서 SES 샌드박스가 해제되면 수신 주소 인증 단계는 자동으로 생략됩니다. 현재 SES 샌드박스 환경에서는 계정 이메일 확인과 수신 주소 인증이 모두 필요합니다. 계정 인증 후에는 로그인 토큰과 연결된 회의의 인증 정보를 갱신하므로 로그아웃하거나 녹음을 중단할 필요가 없습니다. 설정을 다시 열거나 인증 상태를 자동 조회할 때에는 인증 메일을 재발송하지 않습니다.

검증: `npm run test:email`, `python3 tests/email_verification_browser.py` — 브라우저 테스트는 외부 인증·메일 요청을 가로채므로 실제 메일을 보내지 않습니다.

## 미팅 페이지 에이전트 (LangGraph + AgentCore Runtime)

미팅 기록으로 공유용 HTML 미팅록 페이지를 만드는 에이전트입니다. 설계: [`docs/superpowers/specs/2026-10-09-meeting-page-langgraph-runtime-design.md`](docs/superpowers/specs/2026-10-09-meeting-page-langgraph-runtime-design.md) (초기 하네스 설계는 [2026-10-08 문서](docs/superpowers/specs/2026-10-08-meeting-page-agent-design.md))

- **구성**: `agent/runtime/`의 LangGraph 그래프를 AgentCore Runtime(`transmeet_meeting_page`, ARM64 컨테이너)에서 실행 · Claude Opus 5.5(폴백 Opus 5) · Web Search(AgentCore Gateway 커넥터). 백엔드 `page_agent.py`는 Runtime 스트림을 WebSocket `page_stream`으로 전달합니다
- **페이지 구성**: 먼저 열리는 **간결판**(`<pageId>.html`)과 전체 내용을 담은 **시각 회의록**(`<pageId>-full.html`)을 함께 발행합니다. 두 페이지는 같은 그림을 쓰고 위쪽의 `간결히`·`자세히` 링크로 오갑니다. 간결판은 검토가 끝난 본문을 모델 호출 한 번으로 줄여 만들며, 실패하면 시각 회의록만 발행합니다. 페이지 복사와 내보내기(Markdown·Notion)에는 시각 회의록 전체가 쓰입니다(`fullUrl`)
- **발행**: 에이전트가 `publish_page`를 호출하면 백엔드가 검증 후 S3에 올리고 `https://transmeet.hi-yoo.com/p/<meetingId>/<pageId>.html`로 공개
- **UI**: 우측 패널 `회의 페이지` 탭 → 생성 · 미리보기 · 공유 · 재생성 · 공유 해제
- **자동 생성**: `회의 종료`를 누르면 마지막 발언 저장과 제목 준비 후 회의 페이지를 자동 생성하고 페이지 패널에 진행 상황과 결과를 표시합니다. 오디오 정리·요약 완료를 기다리지 않으며, 메일 발송 설정과 무관하게 동작합니다. 이미 생성 중이거나 발행된 페이지는 재사용합니다. 내용을 갱신하거나 이전 형식의 페이지를 지금 형식으로 바꾸려면 `다시 만들기`를 누르세요.

최근 14일의 기존 미팅을 시각 회의록으로 일괄 생성하려면 저장소 루트에서 아래 명령을 실행합니다. 기간은 미팅 생성 시각을 기준으로 하며, 이미 시각 회의록인 페이지와 대화가 없는 미팅은 건너뜁니다. 기존 페이지와 링크 기록은 `agent/.page-backup/`에 백업하고 결과를 JSON으로 남깁니다. 재생성한 페이지는 새 공유 링크를 사용합니다.

```bash
python3 backend/scripts/backfill_visual_pages.py --user-id <계정-ID>          # 대상 확인
python3 backend/scripts/backfill_visual_pages.py --user-id <계정-ID> --apply  # 생성
```

`--since`, `--until`로 ISO 8601 기간을 지정할 수 있습니다. 시간대가 없는 값은 UTC로 해석합니다. 기본적으로 최대 4건을 병렬로 생성하며 `--concurrency`로 조절할 수 있습니다. 모든 계정을 명시적으로 포함하려면 `--user-id` 대신 `--all-users`를 사용합니다.

```
agent/
  runtime/             LangGraph 그래프(graph.py)·단계별 프롬프트(prompts/)·시각 회의록(visual.py)·간결판(brief.py)·발행(publish.py)
  skills/              단계에서 참고하는 리서치·인사이트·도해 지침과 페이지 스타일·검증기
  samples/             확인용 샘플 미팅
  scripts/             invoke_local.py(--direct 로컬 실행 / --runtime 배포본 호출) · invoke_batch.py(일괄 재생성)
  Dockerfile           Runtime 이미지 (cdk deploy 가 빌드·푸시)
```

### 배포 순서

백엔드 이미지는 `deploy.sh` 범위 밖이므로 직접 빌드합니다. **고유 태그로 푸시**하고 그 태그로 CDK를 배포하세요. `latest`를 푸시한 뒤 강제 재배포하면 태스크 정의가 가리키는 예전 태그 이미지가 다시 뜹니다.

```bash
TAG=$(git rev-parse --short HEAD)-$(date +%Y%m%d%H%M)
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin <WsBackendEcrUri 호스트>
docker build --platform linux/amd64 -t <WsBackendEcrUri>:$TAG backend && docker push <WsBackendEcrUri>:$TAG

# 백엔드 태그 지정 + 에이전트 Runtime 이미지·Gateway·버킷 반영
cd infra && npx cdk deploy -c wsImageTag=$TAG --require-approval never --outputs-file outputs.json && cd ..
./deploy.sh frontend
```

- `-c wsImageTag` 없이 `./deploy.sh infra`를 실행하면 태그가 `latest`로 돌아갑니다.
- 에이전트 Runtime 이미지를 특정 버전으로 고정하려면 `-c agentImageUri=<이미지 URI>`를 함께 넘깁니다.
- `--platform linux/amd64`를 빼면 Fargate 태스크가 기동하지 못합니다. 에이전트 이미지는 ARM64라서 CDK가 빌드할 때 qemu binfmt가 필요합니다.

통합 확인은 `agent/.venv/bin/python agent/scripts/invoke_local.py --direct --sample agent/samples/short-1on1.json`로 합니다. 전체 그래프를 로컬 프로세스에서 실행해 실제 Bedrock·S3·DynamoDB로 페이지를 발행합니다(약 4~5분). 배포된 Runtime을 호출하려면 `--direct` 대신 `--runtime`을 씁니다.

## 사용 가이드와 공유 문서

가이드는 두 가지이며 용도가 다릅니다.

| 가이드 | 위치 | 용도 |
|---|---|---|
| 온라인 사용 가이드 | `docs/guide/` → https://archive.hi-yoo.com/transmeet/guide/ | 링크로 공유. 22개 섹션, 스크린샷 38장, 목차 검색 |
| 오프라인 가이드 | `docs/user-guide/` → `public/guide/index.html` | CSS·이미지를 넣은 파일 하나. 인쇄·PDF용 ([작성 안내](docs/user-guide/README.md)) |

온라인 가이드의 스크린샷은 `docs/guide/capture/capture.py`가 Playwright로 찍습니다. REST·WebSocket·Cognito를 가짜 응답으로 대신하고 `capture/mock_data.py`의 예제 회의만 쓰므로, 실제 계정이나 회의 내용이 화면에 나오지 않습니다.

```bash
# 1) 가짜 엔드포인트로 개발 서버 실행
NEXT_PUBLIC_API_ENDPOINT=https://api.guide.test NEXT_PUBLIC_WS_ENDPOINT=wss://ws.guide.test \
NEXT_PUBLIC_COGNITO_USER_POOL_ID=us-east-1_GUIDE0000 NEXT_PUBLIC_COGNITO_CLIENT_ID=guideclient000 \
NEXT_PUBLIC_COGNITO_REGION=us-east-1 npx next dev -p 3311

# 2) 스크린샷 다시 찍기 (인자로 파일명 일부를 주면 해당 화면만)
python3 docs/guide/capture/capture.py [이름]

# 3) 가이드·STT 비교 리포트 업로드 + CloudFront 무효화
docs/guide/publish.sh
```

- 캡처 브라우저는 `capture/fonts.conf`로 한글 글꼴을 Noto Sans KR로 고정합니다. 서버 기본 글꼴(WenQuanYi)을 쓰면 자간이 깨져 보입니다.
- `publish.sh`는 아래 문서를 올립니다.
  - `/transmeet/guide/`: 온라인 사용 가이드
  - `/transmeet/stt-benchmark/`: [서울 리전 STT 스트리밍 비교](https://archive.hi-yoo.com/transmeet/stt-benchmark/) 리포트
  - `/transmeet/`: 문서 목록 페이지
- `archive.hi-yoo.com`(비공개 S3 + CloudFront OAC)은 TransMeet CDK 스택과 별도로 만든 공용 아카이브입니다. `deploy.sh`나 `cdk deploy`가 건드리지 않습니다. 공개 링크이므로 계정 ID, 엔드포인트, 실제 회의 내용이 없는지 확인한 뒤 올리세요.

## Architecture

> draw.io 상세 다이어그램: [`docs/transmeet-architecture.drawio`](docs/transmeet-architecture.drawio)

```mermaid
graph LR
  subgraph Client
    U[👤 User<br/>Browser / PWA]
  end

  subgraph CF[☁️ CloudFront CDN]
    direction TB
    CF_MAIN[CloudFront<br/>Distribution]
  end

  subgraph Frontend
    S3[S3<br/>Next.js Static]
  end

  subgraph Auth
    COG[Cognito<br/>User Pool]
  end

  subgraph WS_Path[Real-time WebSocket Path]
    ALB[ALB]
    ECS[ECS Fargate<br/>FastAPI :8000]
  end

  subgraph STT[Speech-to-Text]
    SM[SageMaker<br/>Whisper · Qwen · Nemotron]
    TR[Transcribe<br/>Streaming]
  end

  subgraph AI[AI / ML]
    BR[Bedrock<br/>GPT-6 Luna]
    BR_S[Bedrock<br/>Claude Opus 5.5]
  end

  subgraph REST_Path[REST API Path]
    APIGW[API Gateway<br/>REST]
    L1[Lambda<br/>Meetings]
    L2[Lambda<br/>Summarize]
    L3[Lambda<br/>TTS]
    L4[Lambda<br/>Archive · Notion<br/>Email · Templates]
  end

  subgraph TTS
    PO[Polly<br/>Generative]
  end

  subgraph DB[Database]
    DDB[(DynamoDB<br/>meetings · messages<br/>pages · notion)]
  end

  U -- "HTTPS / WSS" --> CF_MAIN
  U -. "로그인 (ID 토큰)" .-> COG
  CF_MAIN -- "/" --> S3
  CF_MAIN -- "/ws" --> ALB
  CF_MAIN -- "/prod/*" --> APIGW
  ALB -- ":8000" --> ECS
  ECS -- "audio" --> SM
  ECS -- "stream" --> TR
  ECS -- "translate" --> BR
  ECS -- "save" --> DDB
  APIGW --> L1
  APIGW --> L2
  APIGW --> L3
  APIGW --> L4
  L4 --> DDB
  U -- "/p/* 회의 페이지" --> CF_MAIN
  L1 -- "CRUD" --> DDB
  L2 -- "summarize" --> BR_S
  L3 -- "KO→EN" --> BR
  L3 -- "TTS" --> PO

  style Client fill:#f5f5f5,stroke:#666,color:#333
  style CF fill:#8C4FFF11,stroke:#8C4FFF
  style Frontend fill:#3F862411,stroke:#3F8624
  style Auth fill:#DD344C11,stroke:#DD344C
  style WS_Path fill:#ED710011,stroke:#ED7100
  style STT fill:#01A88D11,stroke:#01A88D
  style AI fill:#01A88D11,stroke:#01A88D
  style REST_Path fill:#E7157B11,stroke:#E7157B
  style TTS fill:#01A88D11,stroke:#01A88D
  style DB fill:#C925D111,stroke:#C925D1
```

### WebSocket 메시지 흐름

**Inbound (Client → Server):** 연결 후 첫 메시지는 반드시 `auth`여야 하며, 그 전에는 아무것도 처리하지 않습니다.

| Action | 설명 |
|--------|------|
| `auth` / `refreshAuth` | Cognito ID 토큰으로 인증 (실패 시 4401로 종료) / 토큰 갱신 |
| `ping` / `resume` | Keepalive / 재연결 후 이어받기 |
| `prepareStt` / `sttStatus` | STT 엔진 준비 요청 / 상태 조회 |
| `startRecording` / `stopRecording` | 녹음 시작 (meetingId, speaker, sttProvider 등 설정) / 중지 |
| `sendAudio` / `sendNativeAudio` | 오디오 청크 전송 (브라우저 / iOS 앱) |
| `recoverAudio` / `recoverEnd` | 연결이 끊긴 동안 보관한 녹음 다시 보내기 |
| `endMeeting` / `prepare_audio` | 회의 종료 처리 / 녹음 파일 다운로드 준비 |
| `summarize` | 요약 생성 요청 |
| `generate_page` / `page_status` / `unpublish_page` | 회의 페이지 생성·상태 조회·공유 해제 |
| `importUploadUrl` / `startImport` | 텍스트·오디오 파일 올리기 |
| `clearMessages` | 대화 비우기 |
| `ttsRequest` | 한→영 TTS 요청 |
| `translateMessage` | 빠른 번역 요청 |
| `prepareReply` / `qaRequest` | 답변 후보 준비 / 메모 Q&A |
| `refreshRecordingSchedule` / `retryRecordingSchedule` | 연결된 Notion 일정 다시 읽기 |

**Outbound (Server → Client):**

| Type | Phase | 설명 |
|------|-------|------|
| `subtitle_stream` | `stt_partial` | STT 부분 결과 |
| `subtitle_stream` | `stt` | STT 최종 결과 |
| `subtitle_stream` | `translating` | 번역 진행 중 (스트리밍) |
| `subtitle_stream` | `done` | 번역 완료 |
| `summary_stream` | `chunk` / `done` | 요약 스트리밍 |
| `page_stream` | - | 회의 페이지 생성 진행 상황과 결과 |
| `meeting_end` | - | 회의 종료 처리 단계 |
| `qa_stream` / `meeting_reply` | - | 메모 Q&A 답변 / 답변 후보 |
| `tts_stream` | - | TTS 오디오 응답 |
| `import_status` / `import_message` | - | 파일 올리기 진행 상황과 발언 |
| `stt_status` / `stt_fallback` | - | STT 엔진 상태 / Transcribe로 전환 알림 |
| `audio_ready` | - | 녹음 파일 다운로드 링크 |
| `schedule_lookup` / `schedule_updated` | - | Notion 일정 조회 결과 |
| `recover_ack` / `messages_cleared` | - | 복구 구간 수신 확인 / 대화 비우기 완료 |
| `pong` / `error` | - | Keepalive 응답 / 오류 |

## Infrastructure (AWS CDK)

인프라는 `infra/` 폴더에 AWS CDK (TypeScript)로 구성되어 있습니다.

### AWS Resources

| 리소스 | 이름 | 용도 |
|--------|------|------|
| ECS Fargate | `transmeet-ws-cluster` | WebSocket 백엔드 (실시간 오디오 스트리밍) |
| ECR | `transmeet-ws-backend` | WebSocket 백엔드 컨테이너 이미지 |
| ALB | - | ECS 로드밸런싱 (내부용, CloudFront VPC Origin으로만 접근) |
| API Gateway REST | `transmeet-api` | 회의 CRUD, 요약, TTS |
| Lambda | `transmeet-meetings` | 회의 생성/조회/삭제/제목 생성 |
| Lambda | `transmeet-summarize` | Bedrock Claude 요약 생성 (WebSocket 경로의 폴백) |
| Lambda | `transmeet-tts` | Bedrock 번역 + Polly TTS |
| Lambda | `transmeet-email` | 회의 종료 메일 수신 설정·인증 |
| Lambda | `transmeet-summary-templates` | 내 요약 양식 |
| Lambda | `transmeet-notion` | Notion 연결·일정 조회·회의록 저장 |
| DynamoDB | `transmeet-meetings` | 회의 정보(제목·요약·설정) |
| DynamoDB | `transmeet-messages` | 회의 대화(발언) |
| DynamoDB | `transmeet-pages` | 회의 페이지 발행 기록 |
| DynamoDB | `transmeet-summary-templates` / `-snapshots` | 내 요약 양식과 회의별 사본 |
| DynamoDB | `transmeet-notion` | Notion 연결 정보 (토큰은 KMS 암호화) |
| AgentCore | Runtime `transmeet_meeting_page` + Gateway | 회의 페이지 에이전트와 Web Search |
| S3 | `transmeet-frontend-{account}` | 프론트엔드 정적 호스팅 |
| CloudFront | - | CDN 배포 + WebSocket `/ws` 라우팅 |
| Cognito | `transmeet-users` | 사용자 인증 (선택) |

### REST API Endpoints

```
GET    /archive                  # 보관함 검색 및 관련 회의 조회
POST   /meetings                 # 회의 생성
GET    /meetings                 # 회의 목록
GET    /meetings/{id}            # 회의 상세
DELETE /meetings/{id}            # 회의 삭제
POST   /meetings/{id}/summarize  # 요약 생성
PUT    /meetings/{id}/summary-style  # 회의별 요약 방식 저장
POST   /meetings/{id}/title      # 자동 제목 생성
PUT    /meetings/{id}/tags       # 태그 수정
POST   /tts                      # 한→영 번역 + TTS
```

이 밖에 대화·메모(`/meetings/{id}/messages`), Notion(`/meetings/{id}/notion`, `/me/notion`), 메일 설정(`/me/email`), 내 요약 양식(`/me/summary-templates`), 태그 관리(`/archive/tags`) 경로가 있습니다. 모든 경로는 Cognito ID 토큰을 `Authorization` 헤더로 받습니다.

### 회의 보관함과 에이전트 조회

녹음 화면의 **회의 보관함**에서 프로젝트 이름이나 질문으로 검색합니다. 예를 들어 “출시를 미룬 이유가 뭐였지?”를 입력하면 ‘검증이 끝날 때까지 배포를 보류하자’처럼 표현이 다른 발언도 찾을 수 있습니다. 제목에 `[프로젝트 이름]` 또는 `#태그`를 쓰면 하나의 주제로 묶입니다. 요약 아래의 **관련 회의 보기**는 같은 주제를 다룬 회의와 근거 발언을 엽니다.

첫 화면은 전체 회의 카드입니다. 왼쪽에서 **기간**(최근 7일·30일·90일), **그룹** 하나, **태그** 여러 개를 따로 골라 거릅니다. 태그를 여러 개 고르면 그중 하나라도 다룬 회의가 나옵니다. 검색도 이 조건과 함께 씁니다. 그룹은 고객, 팀, 프로젝트처럼 회의를 나누는 이름이고 섞어 써도 됩니다. 오른쪽에는 거른 회의의 최근 결정, 자주 다룬 태그, 월별 회의 수가 나오고, 월별 막대를 누르면 그 달의 회의만 봅니다. 양쪽 패널은 사이의 손잡이를 끌어 너비를 바꾸고, 두 번 누르면 기본 너비로 돌아갑니다.

**그룹과 태그.** 회의 화면의 **회의 정보 → 그룹과 태그 → 편집**이나 보관함의 **태그 편집**에서 답니다.

- **그룹**은 고객·팀·프로젝트 이름 하나입니다. 고른 그룹은 제목과 따로 회의 항목의 `group`에 저장하고 회의 목록과 제목 옆에 따로 보여 줍니다. 그룹을 골라도 제목은 그대로이고, AI가 제목을 짓거나 Notion 일정을 연결할 때만 `[그룹] 안건`으로 붙입니다. 이미 붙은 `[그룹]`은 그룹을 바꾸거나 지울 때 함께 고칩니다. 나중에 제목을 고치거나 다른 말머리가 붙은 일정을 연결해도 그룹은 바뀌지 않습니다. 반대로 제목에 `[이름]`이 있어도 그룹으로 보지 않습니다. 회의에서 이런 이름을 거의 말하지 않아 자동으로 추측하지 않습니다.
- **태그**는 최대 8개입니다. AI는 **이미 쓰는 태그에서 먼저 고르고**, 맞는 것이 없을 때만 새로 만듭니다. 주제와 함께 `고객`·`내부`·`행사` 중 하나도 답니다. 제목에 `internal`·`1:1`·`내부 회의`가 있으면 `내부`입니다. 이 세 태그는 거르는 데만 쓰고 관련 회의를 찾는 데는 쓰지 않습니다.

보관함의 **태그 관리**에서 그룹과 태그의 이름을 바꾸거나 지우면 그것이 달린 모든 회의에 적용됩니다. 이미 있는 이름으로 바꾸면 하나로 합칩니다. 한 번만 쓰인 태그가 쌓이면(12개 이상, 지난 정리보다 6개 이상 늘었을 때) 다음 회의의 태그를 달기 전에 **자동으로 비슷한 것끼리 묶습니다**. 직접 이름을 정했거나 회의에 직접 단 태그는 자동 정리가 바꾸지 않습니다. 잘못 묶인 이름은 `수정`에서 **분리**하고, 빠진 태그는 `쓰지 않는 태그`에서 다시 쓸 수 있습니다. **AI로 정리**를 누르면 바로 정리안을 보고 고른 것만 적용합니다. 바꾸거나 지운 이름은 규칙으로 저장해 앞으로 AI가 다는 태그에도 적용합니다(`PUT /archive/tags`).

직접 고친 태그는 요약을 다시 만들어도 바뀌지 않습니다(`PUT /meetings/{id}/tags`). `AI 설정`을 누르면 AI가 정한 태그로 돌아갑니다. 고친 값은 회의 항목의 `tags`에, AI가 정한 값은 보관함 항목의 `extracted`에 따로 저장합니다.

**지난 회의.** **회의 정보**에서 그룹을 고르면 같은 그룹의 지난 회의가 표시됩니다. **관련 회의**에서는 함께 다룬 주제와 회의를 볼 수 있습니다. 요약 하단의 **관련 회의 보기**를 누르면 이 목록으로 이동합니다. 회의 뒤의 진행 상황은 알 수 없으므로 할 일은 쓰지 않고 그때의 주제와 결정만 보여 줍니다. 요약이 바뀔 때 한 번 만들어 저장합니다(`infra/lambda/archive/digest.ts`).

에이전트도 로그인한 사용자의 Cognito ID 토큰으로 같은 `GET /archive`를 호출할 수 있습니다. `q`는 검색어, `topic`은 응답에 있는 주제의 `key`, `relatedTo`는 기준 회의의 ID입니다. 조건은 함께 쓸 수 있습니다. 예를 들어 `GET /archive?q=파일럿`으로 회의를 찾은 뒤 `GET /archive?relatedTo=<meetingId>`로 이어갑니다.

- `results[].topics`는 회의에 연결된 주제이고, `matchedTopics`는 이번 조회에서 연결된 주제 키입니다. `evidence`는 원문·시각·발언 ID를 제공합니다. `/?from=archive&meeting=<meetingId>&message=<messageId>`에서 해당 발언을 확인합니다.
- `nextCursor`가 있으면 같은 조건에 `cursor`를 추가해 계속 조회합니다. 중간 페이지의 결과가 비어 있어도 다음 페이지에 일치하는 회의가 있을 수 있습니다. 전체 결과는 `score` 내림차순, 동점이면 회의 날짜 내림차순입니다. 주제별 `count`는 페이지별 집계입니다.
- 보관함은 조회 시 DynamoDB에 회의별 주제와 근거 발췌를 저장하고 원본이 바뀌면 갱신합니다. 긴 회의는 후보 어휘가 일치할 때 원문을 추가 조회합니다. 개인 메모는 발언 근거에서 제외합니다.
- 태그는 색인 작업자가 요약을 읽고 Sonnet으로 최대 3개를 정합니다(`infra/lambda/archive/topics.ts`). 사용자의 태그 목록을 번호로 주고 고르게 하며, 목록이 10개 이상이면 고른 태그가 하나라도 있을 때 새 태그를 버립니다. 제목의 `[이름]`·`#태그`는 항상 태그가 됩니다. 제목이나 요약이 바뀔 때만 다시 정합니다. 태그 이름 규칙은 사용자별로 `ArchiveTagRules` 테이블에 두고 읽을 때 적용하며(`src/lib/tagRules.ts`), 직접 고친 회의에는 적용하지 않습니다. 근거 발언은 태그 이름이나 그 회의에서 쓴 표현이 실제로 나온 발언이며, 없으면 `messageId`를 생략합니다. `topicsPending`이 `true`이면 아직 태그를 정하지 못한 회의가 있습니다.
- 보관함 화면은 회의별 주제와 근거 발언을 브라우저(localStorage)에 계정별로 보관합니다. 들어올 때 `GET /archive?stamps=1`로 회의별 변경 표시만 받고, 달라졌거나 주제를 정리 중인 회의만 `GET /archive?ids=<최대 12개>`로 받습니다. 그룹·태그·관련 회의는 브라우저에서 계산하고(`archiveView`), 검색어가 있을 때만 서버에서 검색해 5분간 재사용합니다. 로그아웃하거나 로그인이 풀리면 보관한 내용을 지웁니다.
- **관련 회의**는 드문 주제를 함께 다룰수록 앞에 나옵니다. 회의가 8건 이상이면 전체의 25%를 넘는 회의에 나오는 주제만으로는 관련 회의로 보지 않습니다. 이 계산에는 모든 페이지가 필요하므로 보관함 화면이 `corpus`(페이지별 회의 수와 기준 회의 주제의 등장 횟수)를 더해 `rankRelated`로 처리합니다. API를 직접 쓰는 에이전트는 같은 방식으로 걸러야 합니다.

**의미 검색.** 보관함에 검색어를 입력하면 키워드 결과와 DynamoDB 벡터 검색 결과를 함께 정렬합니다. `results[].semanticSimilarity`는 근거 발언 묶음과 질문의 코사인 유사도입니다. 페이지당 후보 묶음 48개 중 유사도 0.36 이상인 각 회의의 최상위 묶음을 사용합니다. `keywordMatch`가 `false`이면 의미만 가까운 결과입니다. 보관함 화면은 이런 결과 중 가장 가까운 회의보다 유사도가 0.12 넘게 낮은 것을 숨깁니다(`dropWeakMatches`). 키워드 검색은 검색어가 두 단어 이하이면 모두, 그보다 길면 절반 이상이 요약 또는 한 발언 안에서 (제목·주제와 합쳐) 맞아야 합니다. 벡터 인덱스의 사용자 파티션은 인증 토큰에서 결정하며, 검색 시 원본 회의 버전과 실제 발언을 다시 확인합니다.

- `semanticStatus`가 `indexing`이면 이 페이지에 색인 중인 회의가 있습니다. 에이전트는 같은 조건과 커서로 다시 조회할 수 있고, 보관함은 세 차례 자동으로 갱신합니다. `ready`는 색인 쓰기 완료 상태입니다. DynamoDB의 벡터 인덱스에는 쓰기가 비동기로 반영됩니다. `unavailable`이면 현재 응답에는 키워드 결과를 제공합니다.
- 기존 회의도 보관함이 읽으면 색인 대상이 됩니다. DynamoDB Streams 작업자가 개인 메모를 제외하고, 연속 발언을 최대 세 개씩 묶어 Bedrock `cohere.embed-v4:0` 모델로 512차원 임베딩을 만듭니다. 벡터 테이블에는 임베딩과 원문 위치를 저장합니다. 회의 변경 시 동일한 묶음은 기존 벡터를 재사용하고, 대화 비우기·회의 삭제 시 이전 묶음을 정리합니다.
- CDK 스택이 임베딩 모델 호출 권한을 부여합니다. 배포 계정은 `us-east-1`에서 해당 Bedrock 모델을 사용할 수 있어야 합니다. API 연결이 없는 로컬 예시 화면은 키워드 검색을 사용합니다.

### WebSocket

CloudFront `/ws` 경로를 통해 ECS Fargate 백엔드에 WebSocket 연결합니다.

```
Client → wss://{CloudFront}/ws → ALB → ECS Fargate (포트 8000)
```

### Deploying Infrastructure

```bash
# Prerequisites
npm install -g aws-cdk
aws configure  # AWS credentials 설정

# CDK bootstrap (최초 1회)
cd infra && npx cdk bootstrap

# 인프라만 배포
./deploy.sh infra

# 프론트엔드만 배포
./deploy.sh frontend

# 인프라·프론트엔드 배포 (백엔드 이미지 빌드·푸시는 위 순서 참고)
./deploy.sh all

# 변경사항 미리 보기
./deploy.sh diff

# 인프라 삭제
./deploy.sh destroy
```

### Infrastructure Directory

```
infra/
  bin/
    transmeet.ts        # CDK app entry point
  lib/
    transmeet-stack.ts  # Main CDK stack
  lambda/
    meetings/           # CRUD + 제목 생성 + 대화·메모·태그
    summarize/          # 요약 생성 (Claude Opus 5.5)
    tts/                # 한→영 번역 + Polly TTS
    archive/            # 회의 보관함 검색·태그·의미 검색 색인
    notion/             # Notion 연결·일정 조회·회의록 저장
    email/              # 회의 종료 메일 수신 설정·인증
    summary-templates/  # 내 요약 양식
    shared/             # Lambda 공용 코드 (소유자 확인, 대화 저장, 프롬프트)
  package.json
  tsconfig.json
  cdk.json
```

### 초대 계정과 비밀번호 관리

공개 회원가입은 Cognito 사용자 풀에서 차단합니다. 승인한 사용자만 관리자가 계정을 생성해 초대합니다.

1. AWS 콘솔에서 Cognito → `transmeet-users` → 사용자 생성으로 이동합니다.
2. 승인한 사용자의 이메일을 입력하고 **초대 이메일 전송** 및 **임시 비밀번호 자동 생성**을 선택합니다.
3. 사용자는 초대 메일의 접속 주소와 임시 비밀번호로 로그인하고 본인 비밀번호를 설정합니다.
4. 로그인 후 **설정 → 계정·연결**에서 이메일을 인증합니다. 인증된 이메일로만 비밀번호를 복구할 수 있습니다.

현재 임시·일반 비밀번호 정책은 **최소 8자**이며, 대문자·소문자·숫자·특수문자 포함은 필수가 아닙니다.
임시 비밀번호는 **7일** 동안 유효합니다. 만료되었다면 관리자가 초대를 재전송해 새 임시 비밀번호를 발급합니다.
사용자의 이메일 소유권을 확인하지 않고 `email_verified` 속성을 임의로 설정하지 않습니다.

CLI로 초대할 때도 `--temporary-password`를 생략하면 Cognito가 정책에 맞는 임시 비밀번호를 자동 생성하고 이메일로 보냅니다.
`USER_POOL_ID`는 CDK 배포 결과의 `UserPoolId`를 사용합니다.

```bash
aws cognito-idp admin-create-user \
  --region us-east-1 \
  --user-pool-id "$USER_POOL_ID" \
  --username "approved@example.com" \
  --user-attributes Name=email,Value=approved@example.com \
  --desired-delivery-mediums EMAIL
```

- 로그인 상태에서 변경: **설정 → 계정·연결 → 비밀번호 변경**. 현재 비밀번호를 확인하고 변경하며, 진행 중인 회의는 유지합니다.
- 비밀번호 분실: **로그인 → 비밀번호 찾기**. 이메일의 인증 코드와 새 비밀번호를 입력한 뒤 다시 로그인합니다.
- 초대 메일만 받은 상태이거나 이메일을 아직 인증하지 않았다면, 복구 대신 관리자에게 초대 재전송을 요청합니다.
- 계정 이메일 인증은 회의 종료 메일의 SES 수신 주소 인증과 별개입니다. 비밀번호 관리에는 회의 메일 수신 설정이 필요하지 않습니다.

## Backend (FastAPI)

Python FastAPI 기반 WebSocket 서버로, ECS Fargate에서 실행됩니다.

### 주요 기능

- **4가지 STT** — Whisper, Qwen3-ASR, Nemotron (SageMaker) 또는 Amazon Transcribe 선택
- **화자** — 자동 화자 분리는 쓰지 않고, 모든 발언을 녹음 시작 시 지정한 화자로 저장 (화면은 화자 3명 이상도 표시)
- **스트리밍 번역** — Bedrock 스트리밍으로 부분 번역 실시간 전달. 요청의 `modelId`는 설정 화면의 두 모델만 받고, 그 밖의 값은 서버 기본 모델로 바꿉니다
- **Hallucination 필터링** — 비언어적 소리, 구독 유도 문구 등 자동 제거
- **오디오 버퍼링** — WAV 청크 결합과 수신 후 600ms 지연 전송 (SageMaker 모드)
- **발화 병합** — 같은 화자의 연속 발화를 하나로 합치기 (2초 딜레이)

### Python Dependencies

```
fastapi==0.168.4
uvicorn[standard]==0.32.1
aiobotocore==3.9.2
boto3==1.43.106
amazon-transcribe==0.6.4
aws-sdk-sagemaker-runtime-http2==0.12.0
pydantic-settings==2.7.0
PyJWT[crypto]==2.15.1
```

테스트는 `pip install -r backend/requirements-dev.txt` 후 `cd backend && python -m pytest`로 실행합니다. `tests/test_whisper_server.py`의 일부는 추론 서버용 `transformers`가 있어야 통과합니다.

## Environment Variables

```bash
# AWS Configuration
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=your_access_key_id
AWS_SECRET_ACCESS_KEY=your_secret_access_key

# SageMaker Whisper
WHISPER_ENDPOINT=whisper-large
# 선택형 JumpStart STT 엔드포인트 (배포 후 설정)
QWEN_ASR_ENDPOINT=
NEMOTRON_ASR_ENDPOINT=

# Bedrock
TRANSLATION_MODEL_ID=global.openai.gpt-6-luna
BEDROCK_MODEL_ID=global.anthropic.claude-haiku-5-5

# API Gateway REST
NEXT_PUBLIC_API_ENDPOINT=https://your-api-gateway-endpoint

# WebSocket (CloudFront /ws)
NEXT_PUBLIC_WS_ENDPOINT=wss://your-cloudfront-domain/ws

# Cognito (CDK 배포 후 설정)
NEXT_PUBLIC_COGNITO_USER_POOL_ID=us-east-1_xxxxxxxxx
NEXT_PUBLIC_COGNITO_CLIENT_ID=xxxxxxxxxxxxxxxxxxxxxxxxxx
NEXT_PUBLIC_COGNITO_REGION=us-east-1
```

## License

MIT
