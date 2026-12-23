# Hi Drive에서 가이드 미리보기

Hi Drive에 미리보기용으로 올릴 파일은 **`hi-drive-preview.html`**입니다. 차트 이미지와 스타일이 HTML 안에 들어 있어, 이 파일만으로 읽을 수 있습니다.

기존 `index.html`은 `guide-assets/`의 이미지·CSS·JavaScript를 사용하는 웹 가이드입니다. 2026-10-31 확인한 Hi Drive의 HTML 미리보기는 외부 파일과 JavaScript를 차단하므로, 파일을 모두 업로드했더라도 차트나 탐색 기능이 표시되지 않을 수 있습니다.

미리보기용 파일은 모든 문서를 순서대로 표시하며 JavaScript를 사용하지 않습니다. 따라서 검색·모델 탭·자동 코드 복사 버튼은 없고, 코드 텍스트는 직접 선택해 복사합니다. 배포 명령과 오디오 송수신 코드는 원본과 동일합니다.

원본을 수정한 뒤 미리보기를 다시 만들려면 다음을 실행합니다.

```bash
python -m pip install -r requirements-guide.txt
python build_guide.py
python build_hidrive_preview.py
```

웹 브라우저에서 전체 탐색 기능을 사용하려면 기존 `index.html`과 `guide-assets/`를 함께 열거나, 정상적으로 호스팅된 웹 가이드를 사용합니다.
