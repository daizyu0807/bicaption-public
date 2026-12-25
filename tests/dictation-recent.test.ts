import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRecentDictationItems, recentDictationText } from '../electron/dictation-recent.js';
import type { DictationLearningRecord } from '../electron/types.js';

function record(id: string, createdAtMs: number, over: Partial<DictationLearningRecord> = {}): DictationLearningRecord {
  return {
    id, sessionId: `s-${id}`, createdAtMs, sourceLang: 'zh-TW', literalTranscript: '', dictionaryText: '',
    finalText: '', rewriteBackend: 'disabled', rewriteApplied: false, latencyMs: 0, candidates: [], ...over,
  };
}

test('recent dictations are newest first, capped at five, and skip empty text', () => {
  const records = [1, 2, 3, 4, 5, 6, 7].map(n => record(`r${n}`, n, { finalText: `第${n}句` }));
  records.push(record('empty', 100, { finalText: '  ', literalTranscript: '' }));
  const items = buildRecentDictationItems(records);
  assert.deepEqual(items.map(i => i.id), ['r7', 'r6', 'r5', 'r4', 'r3']);
});

test('a correction wins over the polished text, which wins over the raw transcript', () => {
  assert.equal(recentDictationText(record('a', 1, { correctedText: '修正', finalText: '整理', literalTranscript: '原文' })), '修正');
  assert.equal(recentDictationText(record('b', 1, { finalText: '整理', literalTranscript: '原文' })), '整理');
  assert.equal(recentDictationText(record('c', 1, { literalTranscript: '原文' })), '原文');
});

test('labels collapse whitespace and cut long text to 48 characters', () => {
  const long = '字'.repeat(60);
  const [item] = buildRecentDictationItems([record('x', 1, { finalText: `第一行\n第二行  ${long}` })]);
  assert.equal(item.label.includes('\n'), false);
  assert.equal(Array.from(item.label).length, 49);
  assert.ok(item.label.endsWith('…'));
  assert.equal(item.text.includes('\n'), true);
});
