# Notes, conversation visibility and recording implementation plan

> **For agentic workers:** Use superpowers:executing-plans task-by-task.

**Goal:** Save plain notes, opt into replies, hide the conversation, and improve recording lifecycle handling.

**Architecture:** Keep existing settings and panel components. Add an authenticated, idempotent plain-note REST operation to the existing meetings handler. Preserve message identity across asynchronous responses. Configure the capture audio session and expose interruptions.

**Tech Stack:** Next.js / React / TypeScript, API Gateway / DynamoDB, Web Audio.

**Spec:** `docs/superpowers/specs/2026-11-21-notes-display-recording-design.md`

## Global constraints

- Conversation visibility never controls capture or storage.
- Reply-disabled notes call neither translation, TTS nor QA.
- Existing preferences default to reply enabled and conversation visible.
- Do not claim mobile background continuity without device verification.
- Preserve existing unrelated working tree changes. Deployment authorized in the user follow-up and completed on 2026-11-21.

## Review focus

- A note retry must not increment messageCount twice.
- A deleted or unowned meeting must reject note creation.
- Reload must preserve individual notes instead of merging them.
- Hidden conversation must leave stop controls and utility panels accessible.
- Interrupted capture must display its state and clean up listeners on stop.

### Task 1: Plain notes and reply switch

- [x] Add API tests for ownership, input validation, persistence and duplicate retry.
- [x] Add POST to the messages resource, validate a client UUID and text, write note plus meeting count transactionally.
- [x] Add `noteOnly` message metadata to server loading and UI mapping. Never merge `me` messages.
- [x] Add persisted `receiveReplies`, composer switch and visible save errors.
- [x] Submit plain notes via REST; reply mode requires a connected socket and retains the existing translation/TTS behavior.
- [x] Route TTS/QA responses by message identity, and bind reply decisions to submission.

### Task 2: Conversation visibility

- [x] Add persisted `showConversation` and a settings switch.
- [x] Remove conversation panel and mobile tab when disabled; open the utility panel.
- [x] Use the utility panel for recording control placement and full desktop width.
- [x] Browser-check hidden conversation, recording continuity, stop and restored preference.

### Task 3: Capture lifecycle

- [x] Evaluate AudioWorklet in the real browser. Excluded after module-loading and resume stalls reproduced outside the app in Chromium 140 (both shell and full browser).
- [x] Preserve the existing PCM collection and Worker timer; test lifecycle behavior separately.
- [x] Request a capture audio session when available; restore it on cleanup.
- [x] Detect context suspension / track mute / track end and show a persistent notice.
- [x] Attempt context recovery on visibility/focus; never silently claim lost audio was captured.
- [x] Verify browser capture and interruption recovery. Mobile OS continuity remains a device test.

### Final validation

- [x] Run affected API tests and all Node unit tests.
- [x] Run TypeScript checking, lint and production build.
- [x] Run browser scenarios at desktop and mobile viewport sizes.
- [x] Inspect final diff and report actual results and device limitations.

## Verification record

- Node unit suite: 171 passed (`node --experimental-strip-types --experimental-default-type=module --test tests/*.test.mjs`).
- `tests/notes_browser.py`: desktop 1280px and mobile 375px passed, including failed-note preservation across meeting switches, retry identity, disconnected plain-note saves, hidden conversation during capture, interruption and recovery.
- `tests/meeting_controls_browser.py`: desktop, narrow desktop, mobile, compact dark and disconnected scenarios passed; no runtime errors.
- Root TypeScript, infrastructure TypeScript and the modified Lambda TypeScript checks passed.
- `npm run lint` and `npm run build` passed. Build reports an existing outdated Browserslist database warning.
- Independent review found note loss during hydration; fixed with `mergeNotesAfterLoad` and verified again by the reviewer.
- Existing recording-control regression expected a 44px minimum target; controls now retain that minimum on desktop as well as touch screens.
- Deployed on 2026-11-21: CloudFormation change set `notes-20261121-114424` completed; frontend uploaded; CloudFront invalidation `I5970XUMFU35P1CR4IBZH8Z3J0` completed. The recording service retained its existing task definition.
- Outstanding device check: continuous capture during a real phone's app switch or screen lock. Browser interruption/recovery tests do not establish mobile OS background support.

## Deployment verification

- The deployed Lambda package hash matches the release artifact.
- Using a temporary isolated meeting: note creation returned 201, retry returned 200, reload returned one note, and messageCount remained 1. Foreign-owner and invalid requests returned 404 and 400. Test data was removed in cleanup.
- API Gateway POST uses the Cognito user-pool authorizer and the expected Lambda proxy integration; unauthenticated HTTP requests returned 401.
- Production HTML, service worker and app page script returned HTTP 200 with hashes matching the local production build. Mutable files use no-cache; hashed scripts use immutable caching.
- Browser checks against production assets passed at 1280px and 375px. Authentication, meeting APIs and WebSocket requests were intercepted with fixtures for these browser checks; persistence was verified separately against the deployed Lambda and DynamoDB.
- Actual mobile OS app-switch / lock-screen continuous capture remains unverified.

## Follow-up: capture stopped while mobile screen was lowered

- The user reported recording still stops when lowering the mobile screen. Exact device, browser and whether this means app minimization, locking or scrolling remain unanswered.
- Found a concrete recovery gap: `monitorCapture` previously allowed `resume()` only while the document was visible. It now attempts recovery while hidden if a live, enabled, unmuted microphone is present.
- A denied attempt does not spin on repeated state events. Visibility/focus/unmute events allow another attempt; muted or ended input is not treated as usable.
- Updated the interruption notice so it does not imply recovery only begins on returning to the page.
- Verification: 173 Node tests passed; production build passed; browser tests at 1280px and 375px confirmed audio processing and transport resume while visibility remains hidden. Separate tests retain the warning for muted input and recover on unmute.
- Frontend deployed and CloudFront invalidation `I862KH8BR6MXCHC6UJQORJKZ4W` completed. Live HTML, service worker and app chunk hashes match the build; the two browser scenarios passed against deployed assets with account/API/socket fixtures.
- These tests simulate lifecycle state with a real browser AudioContext; they do not reproduce a physical phone's operating-system background policy. Real-device continuous capture is still unverified.
