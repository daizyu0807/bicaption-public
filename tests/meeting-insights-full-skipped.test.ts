import assert from 'node:assert/strict';
import test from 'node:test';
import { generateNativeMeetingInsights } from '../electron/meeting-insights.js';

const line = (i: number) => `L${String(i).padStart(3, '0')}`.padEnd(99, '字');
const transcript = Array.from({length: 60}, (_, i) => line(i)).join('\n');

test('a whole-meeting run reports skipped reminders when any window had to drop them, and still keeps the others', async () => {
  let calls = 0;
  const result = await generateNativeMeetingInsights({transcriptText: transcript, targetLang: 'zh-TW', scope: 'full'}, async request => {
    calls += 1;
    if (request.text.includes('段摘要')) return {status: 'ok', text: JSON.stringify({summary: '整場', topics: ['主題'], reminders: []})};
    const first = calls === 1;
    return {status: 'ok', text: JSON.stringify(first
      ? {summary: '被略過', topics: [], reminders: [], remindersSkipped: true}
      : {summary: '窗', topics: ['T'], reminders: [{text: '提醒', evidence: request.text.slice(0, 10)}]})};
  });
  assert.equal(result.remindersSkipped, true);
  assert.ok(result.reminders.length >= 1, 'reminders from the windows that could quote are kept');
  assert.equal(result.partial, false);
});
