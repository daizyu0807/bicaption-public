import assert from 'node:assert/strict';
import test from 'node:test';
import { POLISH_TIMEOUT_MS, POLISH_TIMEOUT_REASON, polishWithinLimits } from '../electron/dictation-polish.ts';

const options = { enabled: true, language: 'zh-TW', style: 'literal', glossary: '', maxExpansionRatio: 1.3 };
const long = '我們明天下午要一起開會討論這個專案接下來的進度還有預算要怎麼分配才會比較合理';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test('the limit only guards against a stuck helper: it is above every polish time seen', () => {
  assert.equal(POLISH_TIMEOUT_MS, 6000);
});

test('past the limit the original text comes back, and the late reply starts nothing else', async () => {
  let calls = 0;
  let budget = 0;
  const result = await polishWithinLimits(long, options, async (_request, timeoutMs) => {
    calls += 1;
    budget = timeoutMs;
    await sleep(120);
    return { status: 'error', reason: 'generation_failed' };
  }, 40);
  assert.deepEqual(result, { text: long, applied: false, fallbackReason: POLISH_TIMEOUT_REASON });
  assert.ok(budget > 0 && budget <= 40, 'the helper process is given no longer than the limit');
  await sleep(200);
  assert.equal(calls, 1);
});

test('a reply inside the limit is used', async () => {
  const result = await polishWithinLimits(long, options, async () => ({ status: 'ok', text: `${long.slice(0, 16)}，${long.slice(16)}` }), 500);
  assert.equal(result.fallbackReason, undefined);
  assert.ok(result.text.includes('，'));
});
