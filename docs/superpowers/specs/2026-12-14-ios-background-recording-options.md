# iOS 홈 화면 전환 중 녹음 유지 — 설계 제안

사용자는 기존 웹페이지를 계속 제공하면서 설치형 iOS 앱을 추가하는 방식을 선택했다. 구현 및 실기기 확인 절차는 [iOS 앱 안내](../../../ios/README.md)에 있다.

## 확인한 요구와 현상

- 사용자는 iOS에서 홈 화면으로 나가면 녹음이 멈춘다고 확인했다.
- 이전 AudioContext 재개 패치가 사용자의 실제 환경에서는 요구를 충족하지 못했다.
- iOS 버전, 브라우저와 설치형 PWA 여부는 아직 확인되지 않았다.
- 실제 기기에서 중단 시점의 마이크 트랙·오디오 컨텍스트 상태를 수집하지 못했으므로,
  특정 WebKit 버그를 이 기기의 확정 원인으로 단정하지 않는다.

## 현재 구조와 한계

- `src/hooks/useAudioCapture.ts`는 AudioContext의 ScriptProcessor로 PCM을 모으고
  Worker 타이머의 신호를 받아 페이지 자바스크립트에서 WAV를 전송한다.
- `src/lib/audioLifecycle.ts`는 오디오 재개를 시도할 수 있지만,
  운영체제가 페이지 실행이나 마이크 사용을 중단하는 상황을 강제로 해제할 수는 없다.
- `backend/app/ws_handler.py`의 `_streaming_pcm`은 16kHz mono PCM16 WAV만 받는다.
  MediaRecorder의 MP4/AAC 또는 WebM 데이터를 그대로 보내는 교체는 호환되지 않는다.
- 조사 당시 저장소에는 iOS 앱 타깃이나 네이티브 녹음 구현이 없었다.

## 접근 방식

### 웹 유지: 먼저 기기에서 MediaRecorder 검증

마이크 스트림을 직접 MediaRecorder로 녹음하고, 동일한 iPhone에서 홈 전환 중
실제 음성이 보존되는지 확인한다. 지원 API의 존재나 녹음 상태 문자열만으로 성공을
판정하지 않고 녹음된 내용과 시간 구간을 검사해야 한다.

성공하더라도 실시간 서버 전송, 압축 오디오 디코딩, 재접속과 중복 처리를 추가해야 한다.
브라우저의 백그라운드 연속 동작은 별도의 검증 대상이다.
웹만 유지해야 할 때의 후보이며, 아직 검증되지 않은 해결책이다.

### 제안: 기존 화면 + iOS 네이티브 녹음

설치형 iOS 앱에 기존 웹 화면을 담고, 아래 기능을 네이티브에서 담당한다.

1. 사용자가 녹음 시작을 누르면 AVAudioSession과 백그라운드 오디오 기능으로
   마이크를 사용한다. 마이크 권한 설명과 명시적인 정지 조작을 제공한다.
2. 오디오를 먼저 기기 파일에 저장한다. 회의 ID, 조각 순서, 전송 확인 상태를
   기록해 연결이 끊겨도 미전송분을 다시 전송할 수 있게 한다.
3. 인증된 네이티브 전송 경로를 사용한다. 웹 화면에 PCM을 전달해서 전송시키는
   방식에 의존하지 않는다. 기존 PCM/WAV 수신 계약을 가능한 한 유지한다.
4. 서버에는 재전송한 조각을 중복 처리하지 않는 식별·확인 규약을 추가한다.
5. 화면 복귀 시 회의와 녹음 상태를 동기화한다. 통화 등으로 실제 중단된 구간은
   정상 녹음된 것으로 표시하지 않는다.

이 접근은 iOS 앱의 개발·서명·설치와 실제 기기 검증이 필요하다.
단순한 웹 재배포만으로 전달할 수 있는 변경이 아니므로 설치형 앱 확장 여부를
먼저 확인한다. 사용자 강제 종료 후의 지속 녹음을 약속하지 않는다.

## 검증 기준

- 실제 iPhone에서 녹음을 시작하고 홈으로 이동한 뒤 말한 내용이 파일에 남는다.
- 30초와 5분 구간을 각각 검사한다. 재생 가능한 파일의 존재만으로 통과시키지 않는다.
- 네트워크 중단 후 복귀 시 누락·중복 없이 이어서 저장한다.
- 홈 화면 전환과 별도로 화면 잠금 및 통화 중단·복귀를 검증한다.
- 정지하면 마이크, 오디오 세션과 전송 작업이 정리된다.

## 조사 근거

- WebKit 이슈 237878: iOS에서 페이지 백그라운드 전환 시 AudioContext 중단 사례.
  기기별 현재 동작의 보장은 아니며 사용자의 정확한 OS 버전은 미확인이다.
  https://bugs.webkit.org/show_bug.cgi?id=237878
- WebKit MediaRecorder 설명: API 지원과 녹음 형식. 홈 화면에서의 연속 녹음 보장으로
  해석하지 않는다.
  https://webkit.org/blog/11353/mediarecorder-api/
- Apple Audio Session Programming Guide, User-Controlled Playback and Recording Apps:
  녹음용 오디오 세션, audio UIBackgroundModes, 중단과 사용자 제어 지침.
  https://developer.apple.com/library/archive/documentation/Audio/Conceptual/AudioSessionProgrammingGuide/AudioGuidelinesByAppType/AudioGuidelinesByAppType.html
