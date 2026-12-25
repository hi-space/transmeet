# 회의 보관함 재설계 구현 계획

**Goal:** `/archive/`를 녹음 화면과 같은 패널 스타일의 거르기·회의 카드·한눈에 보기 세 칸으로 바꾼다.

**Architecture:** 건수와 집계는 `src/lib/archive.ts`의 순수 함수가 계산한다. `page.tsx`는 데이터와 주소만 맡고, 화면은 컴포넌트 세 개로 나눈다. 서버는 바꾸지 않는다.

**Tech Stack:** Next.js 14 정적 export, Tailwind, node:test, Playwright(Python)

**Spec:** `docs/superpowers/specs/2026-12-25-archive-redesign-design.md`

## Global Constraints

- 할 일은 보이지 않는다. AI 분석과 서버 API를 새로 만들지 않는다.
- `MeetingDigestCard`와 회의 정보 탭은 바꾸지 않는다.
- `?group=`, `?topic=`, `?relatedTo=`, `?view=` 주소는 계속 열린다.
- 1280px 이상만 세 칸, 640px 미만은 그룹·태그를 가로로 민다.

## Review Focus

- 그룹을 고른 뒤 다른 그룹을 골라도 태그가 유지된다. (브라우저 테스트)
- 띄어쓰기·대소문자만 다른 그룹 이름은 한 항목으로 센다. (단위 테스트)
- 날짜가 잘못된 회의가 있어도 월별 집계가 멈추지 않는다. (단위 테스트)
- 비슷한 회의 화면에서 그룹을 골라도 순위는 전체 보관함 기준이다. (단위 테스트)
- 거르기를 바꿔 선택한 카드가 사라지면 오른쪽이 전체 현황으로 돌아간다. (브라우저 테스트)

### Task 1: 건수와 집계

**Files:** Modify `src/lib/archive.ts`, Test `tests/archive.test.mjs`

**Produces:**
- `interface ArchiveFilter extends ArchiveQuery { group?: string; view?: string }`
- `archiveUrl(query: ArchiveFilter): string`
- `inGroup(row: { title: string }, group: string): boolean`
- `archiveView(...)` 반환값에 `all: ArchiveResult[]` 추가(태그로 거르기 전)
- `archiveFacets(docs, rows, { group, topic }): { groups: Facet[]; topics: Facet[]; groupTotal: number; topicTotal: number }`, `Facet = { key: string; label: string; count: number }`. 목록과 순서는 전체 `docs`, 건수는 `rows`에서 반대쪽 조건만 적용해 센다.
- `archiveOverview(docs, topics: Facet[], now: Date): { decisions: { text: string; doc: ArchiveDocument }[]; topics: Facet[]; months: { label: string; count: number }[] }`. 결정은 최신순 5개(회의당 2개까지), 태그는 회의 종류를 빼고 6개, 달은 이번 달까지 6개.

- [x] 위 동작과 Review Focus 2~4번을 단위 테스트로 쓰고 실패를 확인한다.
- [x] 구현하고 `npm run test:ui`를 통과시킨다.

### Task 2: 화면

**Files:**
- Create `src/components/archive/ArchiveFilters.tsx`, `ArchiveMeetingCard.tsx`, `ArchiveOverview.tsx`
- Create `src/hooks/useMediaQuery.ts`: `useMediaQuery(query: string): boolean`
- Modify `src/app/archive/page.tsx`
- Test `tests/archive_browser.py`

- [x] 브라우저 테스트를 새 화면에 맞게 고친다. 그룹과 태그 함께 고르기, 카드 선택과 해제, 예전 `?view=topics` 주소를 추가한다.
- [x] 화면을 구현한다. `ArchiveBrowser`의 key는 `q`만 써서 거르기를 바꿔도 펼친 태그 목록이 유지되게 한다.
- [x] `tsc`, 단위 테스트, 브라우저 테스트(1280·390px)를 통과시킨다.
- [x] 회의 42건으로 1600·1280·1024·390px와 다크 모드를 촬영해 넘침과 읽기를 확인한다.

### Task 3: 배포

- [ ] 커밋하고 `git push origin main`, `./deploy.sh frontend`를 실행한다.
- [ ] 운영 주소가 200이고 새 코드가 들어갔는지 확인한다.
