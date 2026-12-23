# 시각 회의록 간결판 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (이 세션에서 직접 실행).

**Goal:** 시각 회의록을 만들 때 글만 줄인 간결판을 함께 발행해 먼저 보여주고, 상세 회의록은 없앤다.

**Architecture:** 그래프의 `validate` 다음에 `brief` 노드를 둔다. 검토가 끝난 `visual/final.json` 을 모델 호출 한 번으로 줄이고 같은 SVG 로 렌더한다. 발행은 HTML 두 개이고 간결판이 기존 `url` 을 쓴다.

**Tech Stack:** Python 3.13, LangGraph, boto3, TypeScript(Lambda·Next.js)

**Spec:** `docs/superpowers/specs/2026-12-23-brief-visual-page-design.md`

## Global Constraints
- 간결판 키 `p/<meetingId>/<pageId>.html`, 시각판 키 `p/<meetingId>/<pageId>-full.html`.
- 간결판 실패·240초 초과는 시각판만 발행한다(기존 `<pageId>.html`).
- 순서: 결론 → 백그라운드 → 전체 구조 → 회의 정리 → 시사점 → 공식 자료 대조(접힘) → 주제별 핵심.
- 스크립트 금지(CSP sandbox). 전환은 `https` 링크.

## Review Focus
- 모델이 주제·번호·출처를 빼거나 URL·판정을 바꾼다 → 한 번 되묻고, 또 틀리면 시각판만 발행 (Task 1)
- 리서치 출처·시사점·그림이 없는 짧은 회의 → 빈 섹션 없이 렌더 (Task 1)
- 간결판 호출이 멈춘다 → 제한 시간 뒤 시각판 발행 (Task 2)
- 재생성·공유 해제·회의 삭제 뒤 `-full.html` 이 남아 계속 열린다 → 두 키를 항상 지운다 (Task 3)
- 새로고침하지 않은 탭이 `pageStyle: detailed` 를 보낸다 → 오류 대신 시각 회의록으로 만든다 (Task 4)

### Task 1: 간결판 생성·렌더
Files: create `agent/runtime/brief.py`, `agent/runtime/prompts/page_brief.md`, `agent/skills/meeting-minutes-page/assets/brief.css`, `agent/tests/test_brief.py`; modify `runtime/visual.py`(`render_page(..., switch="")`, `LEGEND`), `validate_page.py`(`visual-brief`).
Produces: `brief.write_brief(llm, inp, final, usage) -> dict`, `brief.brief_errors(final, brief) -> list[str]`, `brief.render_brief(inp, brief, svgs, css) -> str`, `brief.switch_nav(current) -> str`.
- [ ] 테스트(누락·변조 감지, 되묻기, 순서, 접힘, 빈 입력, 검증기 통과) → 실패 확인 → 구현 → 통과

### Task 2: 그래프 연결과 상세 회의록 제거
Files: modify `runtime/graph.py`, `runtime/tools.py`, prompts `common.md`·`analyze.md`; delete `assemble.md`, `diagrams.md`, `skills/meeting-diagrams/`, `template.html`, `page.css`, `section-rules.md`, `SKILL.md`(meeting-minutes-page), `evals/`, `patch_page_css.py`와 해당 테스트.
- [ ] 테스트(두 HTML 발행, 실패·시간 초과 시 시각판만, 그림 없는 재시도, `detailed` 거절) → 구현 → 통과

### Task 3: 발행·삭제
Files: modify `runtime/publish.py`(`publish_html(..., full_html=None)`, `page_keys`), `runtime/app.py`, `backend/app/page_agent.py`, `infra/lambda/meetings/index.ts`, `scripts/preview_page.py`, `backend/scripts/backfill_visual_pages.py`.
- [ ] 테스트(두 객체, 링크 치환, 교체·롤백·해제 때 두 키 삭제) → 구현 → 통과

### Task 4: 앱·문서
Files: delete `src/lib/pageStyles.ts`; modify `MeetingPagePanel.tsx`, `page.tsx`, `useWebSocket.ts`, `backend/app/page_agent.py`(`check_page_style`), README, `docs/guide/index.html`, `docs/user-guide/*`, `src/lib/htmlToMarkdown.ts`(전환 링크 생략).
- [ ] 구현 → `tsc`·lint·unit·build

### Task 5: 검토·배포·확인
- [ ] 전체 테스트, 독립 리뷰, main 병합·푸시, 백엔드 이미지 → infra → frontend 배포, 실제 회의 1건 생성, iframe·새 탭 전환 확인
