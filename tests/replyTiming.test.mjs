import test from 'node:test'
import assert from 'node:assert/strict'
import { suggestionDelay } from '../src/lib/replyTiming.ts'

test('finished sentences ask for a suggestion sooner than fragments', () => {
  for (const text of ['금요일 오후에 가능합니다.', '언제 가능할까요?'])
    assert.equal(suggestionDelay(text), 250)
  for (const text of ['내부에서 확인해 보겠습니다', '다음 주에 연락드릴게요 '])
    assert.equal(suggestionDelay(text), 450)
  for (const text of ['금요일', '금요일 오후 가능', '필요', '가격은 다음'])
    assert.equal(suggestionDelay(text), 1000)
})
