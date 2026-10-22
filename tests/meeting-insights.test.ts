import assert from 'node:assert/strict';
import test from 'node:test';
import { generateNativeMeetingInsights, plainerVariants } from '../electron/meeting-insights.js';

test('meeting insights use the native task and recent transcript without an API key', async () => {
  const result = await generateNativeMeetingInsights({transcriptText: 'x'.repeat(3000) + '最近討論 API', targetLang: 'zh-TW'}, async request => {
    assert.equal(request.task, 'meeting-insights');
    assert.equal(request.text.length, 2000);
    assert.ok(request.text.endsWith('最近討論 API'));
    assert.equal(request.language, 'zh-TW');
    return {status: 'ok', text: JSON.stringify({summary: ' 測試 API ', topics: ['API', ''], reminders: []})};
  });
  assert.deepEqual(result, {summary: '測試 API', topics: ['API'], reminders: [], reminderEvidence: []});
});

test('no transcript never calls the native model', async () => {
  await assert.rejects(generateNativeMeetingInsights({transcriptText: ' ', targetLang: 'en'}, async () => {throw new Error('must not call');}), /沒有可分析/);
});

test('auto output language resolves to Traditional Chinese', async () => {
  await generateNativeMeetingInsights({transcriptText: 'test', targetLang: 'auto'}, async request => {
    assert.equal(request.language, 'zh-TW');
    return {status: 'ok', text: '{"summary":"","topics":[],"reminders":[]}'};
  });
});

for (const [reason, message] of [['not_enabled', '啟用 Apple Intelligence'], ['model_not_ready', '尚未就緒'], ['timeout', '逾時'], ['language_unsupported', '不支援'], ['helper_missing', '無法產生洞察']]) {
  test(`${reason} gives an actionable error instead of fabricated insights`, async () => {
    await assert.rejects(generateNativeMeetingInsights({transcriptText: 'hello', targetLang: 'en'}, async () => ({status: 'error', reason})), new RegExp(message));
  });
}

test('invalid response cannot become meeting facts', async () => {
  for (const text of ['', '{}', '{"summary":42,"topics":[],"reminders":[]}', '{"summary":"test","topics":[{}],"reminders":[]}']) {
    await assert.rejects(generateNativeMeetingInsights({transcriptText: 'test', targetLang: 'en'}, async () => ({status: 'ok', text})), /格式不完整/);
  }
});

test('topic repetition and duplicate labels are removed without rewriting the summary', async () => {
  const result = await generateNativeMeetingInsights({transcriptText: '今天討論版本與 API 測試。', targetLang: 'zh-TW'}, async () => ({status: 'ok', text: JSON.stringify({
    summary: '版本版本是逐字原文，不在摘要套用重複詞替換。', topics: ['版本版本', '版本', ' API 測試 ', 'api測試。'], reminders: [],
  })}));
  assert.deepEqual(result.topics, ['版本', 'API 測試']);
  assert.equal(result.summary, '版本版本是逐字原文，不在摘要套用重複詞替換。');
});

test('reminders require a matching quote within the recent excerpt', async () => {
  const result = await generateNativeMeetingInsights({transcriptText: '發布日期還沒定。\nWe should test the API tomorrow.', targetLang: 'zh-TW'}, async () => ({status: 'ok', text: JSON.stringify({
    summary: '發布日期待確認。', topics: ['發布日期'], reminders: [
      {text: '發布日期待確認', evidence: '發布日期還沒定'},
      {text: '發布日期待確認。', evidence: '發布日期還沒定'},
      {text: '指定 Alex 下週發布', evidence: 'Alex 下週發布'},
      {text: '虛構提醒', evidence: ''},
      {text: '測試 API', evidence: 'We should test the API tomorrow.'},
    ],
  })}));
  assert.deepEqual(result.reminders, ['發布日期待確認', '測試 API']);
  assert.deepEqual(result.reminderEvidence, ['發布日期還沒定', 'We should test the API tomorrow.']);
});

test('earlier context excluded from the native request cannot support a reminder', async () => {
  const result = await generateNativeMeetingInsights({transcriptText: '舊議題尚未確認。' + 'x'.repeat(2100), targetLang: 'zh-TW'}, async () => ({status: 'ok', text: JSON.stringify({
    summary: '', topics: [], reminders: [{text: '舊議題待確認', evidence: '舊議題尚未確認'}],
  })}));
  assert.deepEqual(result.reminders, []);
});

test('unstructured reminders are rejected instead of displayed as grounded results', async () => {
  await assert.rejects(generateNativeMeetingInsights({transcriptText: '測試', targetLang: 'zh-TW'}, async () => ({status: 'ok', text: '{"summary":"測試","topics":[],"reminders":["虛構建議"]}'})), /格式不完整/);
});

test('plainer variants drop time prefixes, then speaker labels, and are not repeated', () => {
  const text = '[10:00] 遠端: 下週四發布。\n[10:01] 我方: 好的。';
  assert.deepEqual(plainerVariants(text), [text, '遠端: 下週四發布。\n我方: 好的。', '下週四發布。\n好的。']);
  assert.deepEqual(plainerVariants('只有一行沒有前綴'), ['只有一行沒有前綴']);
});

test('a generation failure is retried on plainer text and the quote is checked against the text that was sent', async () => {
  const sent: string[] = [];
  const result = await generateNativeMeetingInsights({transcriptText: '[10:00] 遠端: 發布日期還沒定。', targetLang: 'zh-TW'}, async request => {
    sent.push(request.text);
    if (request.text.startsWith('[')) return {status: 'error', reason: 'generation_failed'};
    return {status: 'ok', text: JSON.stringify({summary: '發布日期待確認。', topics: [], reminders: [{text: '發布日期待確認', evidence: '發布日期還沒定'}]})};
  });
  assert.equal(sent.length, 2);
  assert.deepEqual(result.reminders, ['發布日期待確認']);
});

test('every variant failing reports a specific, actionable message; other failures are not retried', async () => {
  let calls = 0;
  await assert.rejects(generateNativeMeetingInsights({transcriptText: '[10:00] 遠端: 你好世界。', targetLang: 'zh-TW'}, async () => { calls += 1; return {status: 'error', reason: 'generation_failed'}; }), /沒能產生洞察.*最近一段/);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(generateNativeMeetingInsights({transcriptText: '[10:00] 遠端: 你好世界。', targetLang: 'zh-TW'}, async () => { calls += 1; return {status: 'error', reason: 'timeout'}; }), /逾時/);
  assert.equal(calls, 1);
});

test('the native prompt pins the output language so a transcript in another language does not change it', async () => {
  const { readFileSync } = await import('node:fs');
  const swift = readFileSync(new URL('../swift/apple-intelligence.swift', import.meta.url), 'utf8');
  const insights = swift.slice(swift.indexOf('request.task == "meeting-insights"'), swift.indexOf('request.task == "tidy"'));
  assert.match(insights, /OUTPUT LANGUAGE: write the summary, every topic and the text of every reminder in \\\(language\), whatever language the transcript is in/);
  assert.match(insights, /Traditional Chinese \(繁體中文\)/);
  assert.match(insights, /not in the transcript's language/);
});

test('a reply that had to leave out the quoted reminders is passed on so the window can say so', async () => {
  const skipped = async () => ({status: 'ok' as const, text: JSON.stringify({summary: '摘要', topics: ['預算'], reminders: [], remindersSkipped: true})});
  const result = await generateNativeMeetingInsights({transcriptText: '測試', targetLang: 'zh-TW'}, skipped);
  assert.equal(result.remindersSkipped, true);
  assert.deepEqual(result.reminders, []);
  const normal = await generateNativeMeetingInsights({transcriptText: '測試', targetLang: 'zh-TW'}, async () => ({status: 'ok' as const, text: '{"summary":"s","topics":[],"reminders":[]}'}));
  assert.equal('remindersSkipped' in normal, false);
});

test('the native helper falls back from quoted reminders, to summary and topics, to a plain summary', async () => {
  const { readFileSync } = await import('node:fs');
  const swift = readFileSync(new URL('../swift/apple-intelligence.swift', import.meta.url), 'utf8');
  const insights = swift.slice(swift.indexOf('request.task == "meeting-insights"'), swift.indexOf('request.task == "tidy"'));
  const order = ['generating: MeetingInsights.self', 'generating: MeetingInsightsBasic.self', 'plainSession.respond'].map((needle) => insights.indexOf(needle));
  assert.ok(order.every((index) => index > 0), 'all three tiers exist');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'tried in this order');
  assert.match(swift, /let remindersSkipped = true/);
});
