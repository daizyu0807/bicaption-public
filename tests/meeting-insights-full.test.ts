import assert from 'node:assert/strict';
import test from 'node:test';
import { generateNativeMeetingInsights, splitTranscriptWindows } from '../electron/meeting-insights.js';
import type { AppleIntelligenceRequest } from '../electron/apple-intelligence.js';

const line = (index: number, size = 99) => `L${String(index).padStart(3, '0')}`.padEnd(size, '字');
const transcriptOf = (lines: number) => Array.from({length: lines}, (_, index) => line(index)).join('\n');
const ok = (body: object) => ({status: 'ok' as const, text: JSON.stringify(body)});

test('windows respect the size and line boundaries and keep every line when they fit', () => {
  const text = transcriptOf(30);
  const windows = splitTranscriptWindows(text, 2000, 4);
  assert.equal(windows.length, 2);
  assert.ok(windows.every(window => window.length <= 2000));
  assert.equal(windows.join('\n'), text);
});

test('exactly 2000 characters is one window; one more starts a second', () => {
  assert.equal(splitTranscriptWindows('a'.repeat(2000)).length, 1);
  assert.equal(splitTranscriptWindows('a'.repeat(2001)).length, 2);
});

test('a single line longer than a window is cut', () => {
  assert.deepEqual(splitTranscriptWindows('b'.repeat(4500), 2000, 4).map(window => window.length), [2000, 2000, 500]);
});

test('very long meetings keep the first and last window and sample evenly between', () => {
  const windows = splitTranscriptWindows(transcriptOf(200), 2000, 4);
  assert.equal(windows.length, 4);
  assert.ok(windows[0].startsWith('L000'));
  assert.ok(windows[3].includes('L199'));
});

test('recent scope is one call on the last 2000 characters with no coverage fields', async () => {
  const calls: AppleIntelligenceRequest[] = [];
  const result = await generateNativeMeetingInsights({transcriptText: transcriptOf(60), targetLang: 'zh-TW'}, async request => {
    calls.push(request); return ok({summary: 's', topics: [], reminders: []});
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text.length, 2000);
  assert.equal(result.coverage, undefined);
  assert.equal(result.partial, undefined);
});

test('full scope on a short transcript makes a single call', async () => {
  let calls = 0;
  await generateNativeMeetingInsights({transcriptText: '短會議', targetLang: 'zh-TW', scope: 'full'}, async () => {
    calls += 1; return ok({summary: 's', topics: [], reminders: []});
  });
  assert.equal(calls, 1);
});

test('full scope analyses each window, then merges summaries without quotes', async () => {
  const text = transcriptOf(60) + '\n最後決定下週發布';
  const calls: AppleIntelligenceRequest[] = [];
  const result = await generateNativeMeetingInsights({transcriptText: text, targetLang: 'zh-TW', scope: 'full'}, async request => {
    calls.push(request);
    if (request.text.includes('段摘要')) return ok({summary: '整場摘要', topics: ['發布', '範圍'], reminders: [{text: '偽造提醒', evidence: '第 1 段摘要'}]});
    const index = calls.length;
    const reminders = request.text.includes('最後決定下週發布')
      ? [{text: '確認發布', evidence: '最後決定下週發布'}, {text: '無出處', evidence: '從來沒說過的話'}]
      : [{text: `提醒${index}`, evidence: request.text.slice(0, 10)}];
    return ok({summary: `窗${index}`, topics: [`主題${index}`], reminders});
  });
  const windowCalls = calls.filter(call => !call.text.includes('段摘要'));
  const mergeCall = calls.find(call => call.text.includes('段摘要'))!;
  assert.equal(windowCalls.length, 4);
  assert.ok(windowCalls.every(call => call.text.length <= 2000));
  assert.ok(!mergeCall.text.includes('最後決定下週發布'));
  assert.equal(result.summary, '整場摘要');
  assert.equal(result.reminders[0], '確認發布');
  assert.equal(result.reminderEvidence[0], '最後決定下週發布');
  assert.ok(!result.reminders.includes('偽造提醒'));
  assert.ok(!result.reminders.includes('無出處'));
  assert.equal(result.reminders.length, result.reminderEvidence.length);
  assert.equal(result.partial, false);
  assert.equal(result.coverage?.totalChars, text.length);
});

test('a failed window returns a partial result instead of nothing', async () => {
  let index = 0;
  const result = await generateNativeMeetingInsights({transcriptText: transcriptOf(60), targetLang: 'zh-TW', scope: 'full'}, async request => {
    index += 1;
    if (index === 2) return {status: 'error', reason: 'timeout'};
    return ok({summary: request.text.includes('段摘要') ? '合併' : `窗${index}`, topics: [], reminders: []});
  });
  assert.equal(result.partial, true);
  assert.equal(result.coverage?.failedWindows, 1);
});

test('a failed merge falls back to the window summaries', async () => {
  const result = await generateNativeMeetingInsights({transcriptText: transcriptOf(60), targetLang: 'zh-TW', scope: 'full'}, async request => {
    if (request.text.includes('段摘要')) return {status: 'error', reason: 'timeout'};
    return ok({summary: request.text.slice(0, 4), topics: [], reminders: []});
  });
  assert.equal(result.partial, true);
  assert.ok(result.summary.includes('L000'));
});

test('every window failing reports the real error', async () => {
  await assert.rejects(generateNativeMeetingInsights({transcriptText: transcriptOf(60), targetLang: 'zh-TW', scope: 'full'},
    async () => ({status: 'error', reason: 'not_enabled'})), /啟用 Apple Intelligence/);
});
