import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanNotes, cutLine, estimateTokens, generateMeetingNotes, partBudget, splitIntoParts, tidyNotes, unverifiedNumbers, wholeBudget } from '../electron/meeting-notes.js';
import type { AppleIntelligenceRequest } from '../electron/apple-intelligence.js';

const turn = (index: number, size = 60) => `[10:${String(index % 60).padStart(2, '0')}] 遠端: T${String(index).padStart(3, '0')}`.padEnd(size, '字');
const transcriptOf = (count: number, size = 60) => Array.from({ length: count }, (_, index) => turn(index, size)).join('\n');
const ok = (text: string) => ({ status: 'ok' as const, text });

test('token estimate counts Han characters one each and Latin text about a third', () => {
  assert.equal(estimateTokens('會議紀錄'), 4);
  assert.equal(estimateTokens('abcdef'), 2);
});

test('budgets follow the context size and never fall below the floor', () => {
  assert.ok(partBudget(8192) > partBudget(4096));
  assert.ok(wholeBudget(8192) > wholeBudget(4096));
  assert.equal(partBudget(100), 400);
});

test('parts split between turns, keep every line once and stay inside the budget', () => {
  const lines = transcriptOf(120).split('\n');
  const parts = splitIntoParts(lines, 500);
  assert.ok(parts.length > 1);
  assert.deepEqual(parts.flat(), lines);
  assert.ok(parts.every(part => estimateTokens(part.join('\n')) <= 500 + part.length));
});

test('a turn longer than the budget is cut between sentences and each piece keeps the speaker', () => {
  const long = `遠端: ${'這是一個句子。'.repeat(200)}`;
  const pieces = cutLine(long, 200);
  assert.ok(pieces.length > 1);
  assert.ok(pieces.every(piece => piece.startsWith('遠端: ')));
  assert.ok(pieces.every(piece => estimateTokens(piece) <= 200));
});

test('tidyNotes drops a lead-in, fences and a closing remark', () => {
  assert.equal(tidyNotes('好的，以下是筆記：\n```markdown\n## 主題\n- 重點\n```\n希望有幫助'), '## 主題\n- 重點');
});

test('numbers in the notes that the transcript lacks are reported, commas ignored', () => {
  assert.deepEqual(unverifiedNumbers('價格 1,200 元，共 35 人，版本 3.2', '報價 1200 元 共有 35 個人'), ['3.2']);
});

test('a short transcript is one notes call plus the next-steps call, and the next steps are kept only in the owner format', async () => {
  const calls: AppleIntelligenceRequest[] = [];
  const result = await generateMeetingNotes({ transcriptText: transcriptOf(5), targetLang: 'zh-TW' }, {
    contextSize: 8192,
    generate: async request => {
      calls.push(request);
      if (request.task === 'meeting-notes') return ok('## 主題\n- 已決定：週五上線');
      return ok('- **小明：** 週五前提交\n隨便一句不該留下');
    },
  });
  assert.deepEqual(calls.map(call => call.task), ['meeting-notes', 'meeting-next-steps']);
  assert.equal(result.markdown, '## 主題\n- 已決定：週五上線\n\n## 下一步\n- **小明：** 週五前提交');
  assert.equal(result.partial, false);
  assert.equal(result.coverage.parts, 1);
});

test('NONE from the next-steps call adds no section', async () => {
  const result = await generateMeetingNotes({ transcriptText: transcriptOf(3), targetLang: 'zh-TW' }, {
    contextSize: 8192,
    generate: async request => ok(request.task === 'meeting-notes' ? '## 主題\n- 點' : 'NONE'),
  });
  assert.equal(result.markdown, '## 主題\n- 點');
});

test('a long meeting is summarised part by part with no sampling, then merged', async () => {
  const calls: AppleIntelligenceRequest[] = [];
  const text = transcriptOf(400);
  const result = await generateMeetingNotes({ transcriptText: text, targetLang: 'zh-TW' }, {
    contextSize: 4096,
    generate: async request => {
      calls.push(request);
      return ok(request.task === 'meeting-part' ? '### 主題\n- 點' : request.task === 'meeting-notes' ? '## 總結\n- 全場' : 'NONE');
    },
  });
  const partCalls = calls.filter(call => call.task === 'meeting-part');
  assert.ok(partCalls.length > 1);
  assert.ok(partCalls.length >= result.coverage.parts);
  assert.equal(result.coverage.analyzedChars, text.length - (result.coverage.parts - 1));
  assert.ok(partCalls[0].text.includes('T000'));
  assert.ok(partCalls[partCalls.length - 1].text.includes('T399') || calls.some(call => call.text.includes('T399')));
  assert.equal(result.partial, false);
  assert.equal(result.markdown, '## 總結\n- 全場');
  assert.ok(calls.every(call => estimateTokens(call.text) <= 4096));
});

test('a part the model cannot hold is halved and both halves are tried', async () => {
  let first = true;
  const calls: AppleIntelligenceRequest[] = [];
  const result = await generateMeetingNotes({ transcriptText: transcriptOf(400), targetLang: 'zh-TW' }, {
    contextSize: 4096,
    generate: async request => {
      calls.push(request);
      if (request.task === 'meeting-part' && first) { first = false; return { status: 'error' as const, reason: 'context_exceeded' }; }
      return ok(request.task === 'meeting-notes' ? '## 總結\n- 全場' : request.task === 'meeting-part' ? '### 主題\n- 點' : 'NONE');
    },
  });
  assert.equal(result.partial, false);
  assert.equal(result.coverage.failedParts, 0);
  const partCalls = calls.filter(call => call.task === 'meeting-part');
  assert.ok(partCalls.length >= result.coverage.parts + 1);
});

test('a failing part is counted, the rest still produce notes, and the result says it is partial', async () => {
  let n = 0;
  const result = await generateMeetingNotes({ transcriptText: transcriptOf(400), targetLang: 'zh-TW' }, {
    contextSize: 4096,
    generate: async request => {
      if (request.task === 'meeting-part') { n += 1; if (n === 2) return { status: 'error' as const, reason: 'timeout' }; }
      return ok(request.task === 'meeting-notes' ? '## 總結\n- 全場' : request.task === 'meeting-part' ? '### 主題\n- 點' : 'NONE');
    },
  });
  assert.equal(result.partial, true);
  assert.equal(result.coverage.failedParts, 1);
});

test('every part failing is an error, not an empty note', async () => {
  await assert.rejects(generateMeetingNotes({ transcriptText: transcriptOf(400), targetLang: 'zh-TW' }, {
    contextSize: 4096,
    generate: async () => ({ status: 'error' as const, reason: 'timeout' }),
  }), /逾時/);
});

test('when the final merge fails the part summaries become the notes', async () => {
  const result = await generateMeetingNotes({ transcriptText: transcriptOf(400), targetLang: 'zh-TW' }, {
    contextSize: 4096,
    generate: async request => request.task === 'meeting-part' ? ok('### 主題\n- 點') : { status: 'error' as const, reason: 'generation_failed' },
  });
  assert.equal(result.partial, true);
  assert.ok(result.markdown.includes('## 主題'));
});

test('an empty transcript is refused', async () => {
  await assert.rejects(generateMeetingNotes({ transcriptText: '  ', targetLang: 'zh-TW' }, { contextSize: 8192, generate: async () => ok('x') }), /沒有可分析/);
});

test('cleanNotes drops empty label lines, bare status bullets, repeated bullets and headings left empty', () => {
  const dirty = ['## 主題一', '- 討論更新時間', '- 討論更新時間', '- 狀態：未決定', '- 參與者：未明確', '- 已決定。', '## 空的', '## 主題二', '- 說明：範例需配備', '- 狀態：已確認上線'].join('\n');
  assert.equal(cleanNotes(dirty), ['## 主題一', '- 討論更新時間', '## 主題二', '- 說明：範例需配備', '- 狀態：已確認上線'].join('\n'));
});

test('cleanNotes merges sections that share a heading and drops the repeated bullet', () => {
  const dirty = ['## 版型', '- 甲', '## 其他', '- 乙', '## 版型', '- 甲', '- 丙'].join('\n');
  assert.equal(cleanNotes(dirty), ['## 版型', '- 甲', '- 丙', '## 其他', '- 乙'].join('\n'));
});

import { warmNotesParts, type CachedPart } from '../electron/meeting-notes.js';

const okFor = (request: AppleIntelligenceRequest) => ok(request.task === 'meeting-part' ? '### 主題\n- 點' : request.task === 'meeting-notes' ? '## 總結\n- 全場' : 'NONE');

test('warming summarises every complete part but not the one still growing', async () => {
  const calls: AppleIntelligenceRequest[] = [];
  const cache: CachedPart[] = [];
  const fresh = await warmNotesParts(transcriptOf(400), 'zh-TW', { contextSize: 4096, cache, generate: async request => { calls.push(request); return okFor(request); } });
  assert.ok(fresh >= 1);
  assert.equal(calls.length, fresh);
  assert.equal(cache.length, fresh);
  const again = await warmNotesParts(transcriptOf(400), 'zh-TW', { contextSize: 4096, cache, generate: async request => { calls.push(request); return okFor(request); } });
  assert.equal(again, 0);
});

test('the final notes reuse warmed parts and only summarise what changed', async () => {
  const cache: CachedPart[] = [];
  const warm = await warmNotesParts(transcriptOf(300), 'zh-TW', { contextSize: 4096, cache, generate: async request => okFor(request) });
  const calls: AppleIntelligenceRequest[] = [];
  const result = await generateMeetingNotes({ transcriptText: transcriptOf(400), targetLang: 'zh-TW' }, { contextSize: 4096, cache, generate: async request => { calls.push(request); return okFor(request); } });
  const partCalls = calls.filter(call => call.task === 'meeting-part').length;
  assert.ok(warm >= 1);
  assert.ok(partCalls < result.coverage.parts, `${partCalls} calls for ${result.coverage.parts} parts`);
  assert.equal(result.coverage.failedParts, 0);
  assert.equal(result.markdown, '## 總結\n- 全場');
});

test('a cached part is not reused when its lines, language or the model budget changed', async () => {
  const cache: CachedPart[] = [];
  await warmNotesParts(transcriptOf(300), 'zh-TW', { contextSize: 4096, cache, generate: async request => okFor(request) });
  const edited = transcriptOf(300).replace('T000', 'X000');
  const calls: AppleIntelligenceRequest[] = [];
  await warmNotesParts(edited, 'zh-TW', { contextSize: 4096, cache, generate: async request => { calls.push(request); return okFor(request); } });
  assert.ok(calls.length >= 1);
  const other: AppleIntelligenceRequest[] = [];
  await warmNotesParts(edited, 'en', { contextSize: 4096, cache, generate: async request => { other.push(request); return okFor(request); } });
  assert.ok(other.length >= 1);
});

test('a short transcript needs no warming', async () => {
  assert.equal(await warmNotesParts(transcriptOf(5), 'zh-TW', { contextSize: 8192, cache: [], generate: async () => { throw new Error('not called'); } }), 0);
});
