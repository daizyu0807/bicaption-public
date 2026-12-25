import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addDictionaryRule,
  confirmCorrection,
  extractCorrectionPairs,
  forgetCorrection,
  isEligiblePair,
  listCorrections,
  markPromoted,
  PROMOTE_AT,
  recordCorrectionPairs,
  removeDictionaryRule,
  submitCorrection,
} from '../electron/dictation-corrections.ts';

const withStore = (run: (file: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), 'corrections-'));
  try { run(join(dir, 'corrections.json')); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('a replaced English phrase becomes one pair, spaces and all', () => {
  assert.deepEqual(
    extractCorrectionPairs('我們用 type squeeze 寫 backend，部署在 vessel 上面', '我們用 TypeScript 寫 backend，部署在 Vercel 上面'),
    [{ wrong: 'type squeeze', right: 'TypeScript' }, { wrong: 'vessel', right: 'Vercel' }],
  );
});

test('English glued to Chinese is still found, and edge punctuation is dropped', () => {
  assert.deepEqual(
    extractCorrectionPairs('今天用cloudflow跑了一個。', '今天用Claude Code跑了一個。'),
    [{ wrong: 'cloudflow', right: 'Claude Code' }],
  );
  assert.deepEqual(
    extractCorrectionPairs('今天用 cloudflow，跑了一個', '今天用 Claude Code，跑了一個'),
    [{ wrong: 'cloudflow', right: 'Claude Code' }],
  );
});

test('punctuation edits, pure insertions and pure deletions make no pair', () => {
  assert.deepEqual(extractCorrectionPairs('好像有問題喔現在會重複', '好像有問題喔。現在會重複'), []);
  assert.deepEqual(extractCorrectionPairs('這個 bug 很難重現', '這個 bug 真的很難重現'), []);
  assert.deepEqual(extractCorrectionPairs('呃 這個 bug 很難重現', '這個 bug 很難重現'), []);
});

test('short or ordinary-looking corrections are not eligible', () => {
  assert.equal(isEligiblePair({ wrong: 'is', right: 'in' }), false);
  assert.equal(isEligiblePair({ wrong: '她', right: '他' }), false);
  assert.equal(isEligiblePair({ wrong: '先', right: '線' }), false);
  assert.equal(isEligiblePair({ wrong: 'the', right: 'The' }), false);
  assert.equal(isEligiblePair({ wrong: 'a, b', right: 'ab' }), false);
  assert.equal(isEligiblePair({ wrong: 'x'.repeat(41), right: 'y' }), false);
});

test('terms and longer Chinese words are eligible', () => {
  assert.equal(isEligiblePair({ wrong: 'pump', right: 'prompt' }), true);
  assert.equal(isEligiblePair({ wrong: 'github', right: 'GitHub' }), true);
  assert.equal(isEligiblePair({ wrong: 'kpi', right: 'KPI' }), true);
  assert.equal(isEligiblePair({ wrong: '發線問題', right: '發現問題' }), true);
});

test('a correction is promoted on its second sighting, not before', () => {
  withStore((file) => {
    const pair = { wrong: 'pump', right: 'prompt' };
    const first = recordCorrectionPairs(file, [pair], 1000);
    assert.equal(first.reached.length, 0);
    const second = recordCorrectionPairs(file, [{ wrong: 'Pump', right: 'prompt' }], 2000);
    assert.equal(PROMOTE_AT, 2);
    assert.deepEqual(second.reached.map((item) => [item.wrong, item.count]), [['pump', 2]]);
    markPromoted(file, pair);
    const third = recordCorrectionPairs(file, [pair], 3000);
    assert.equal(third.reached.length, 0);
    assert.deepEqual(listCorrections(file).map((item) => [item.count, item.promoted]), [[3, true]]);
  });
});

test('different corrections of the same word are counted separately', () => {
  withStore((file) => {
    recordCorrectionPairs(file, [{ wrong: 'pump', right: 'prompt' }], 1);
    const result = recordCorrectionPairs(file, [{ wrong: 'pump', right: 'pump up' }], 2);
    assert.equal(result.reached.length, 0);
    assert.equal(listCorrections(file).length, 2);
  });
});

test('forgetting a correction removes only that pair', () => {
  withStore((file) => {
    recordCorrectionPairs(file, [{ wrong: 'pump', right: 'prompt' }, { wrong: 'vessel', right: 'Vercel' }], 1);
    const left = forgetCorrection(file, { wrong: 'PUMP', right: 'prompt' });
    assert.deepEqual(left.map((item) => item.wrong), ['vessel']);
  });
});

test('adding a rule appends one line and refuses duplicates and conflicts', () => {
  const base = 'Claude <= Cloud || AI, model\nVercel <= vessel';
  const added = addDictionaryRule(base, { wrong: 'pump', right: 'prompt' });
  assert.deepEqual(added, { text: `${base}\nprompt <= pump`, added: true });
  assert.deepEqual(addDictionaryRule(added.text, { wrong: 'PUMP', right: 'prompt' }), { text: added.text, added: false, reason: 'duplicate' });
  assert.deepEqual(addDictionaryRule(added.text, { wrong: 'pump', right: 'pomp' }), { text: added.text, added: false, reason: 'conflict' });
  assert.deepEqual(addDictionaryRule(base, { wrong: 'vessel', right: 'Vercel' }), { text: base, added: false, reason: 'duplicate' });
  assert.deepEqual(addDictionaryRule('', { wrong: 'pump', right: 'prompt' }), { text: 'prompt <= pump', added: true });
});

test('a spelling already used as a spoken form in an arrow rule counts as taken', () => {
  assert.equal(addDictionaryRule('chat gpt => ChatGPT', { wrong: 'chat gpt', right: 'ChatGPT' }).added, false);
});

test('removing a rule drops only the exact line', () => {
  const text = 'Vercel <= vessel\nprompt <= pump\nClaude <= Cloud || AI';
  assert.equal(removeDictionaryRule(text, { wrong: 'pump', right: 'prompt' }), 'Vercel <= vessel\nClaude <= Cloud || AI');
});

test('the same correction in two sentences waits for confirmation, and only confirming writes the rule', () => {
  withStore((file) => {
    const first = submitCorrection({ correctionsPath: file, finalText: '今天用 cloudflow 跑了一個', correctedText: '今天用 Claude Code 跑了一個', dictionaryText: 'Vercel <= vessel', nowMs: 1 });
    assert.equal(first.ready.length, 0);
    const second = submitCorrection({ correctionsPath: file, finalText: '我用 cloudflow 寫程式', correctedText: '我用 Claude Code 寫程式', dictionaryText: 'Vercel <= vessel', nowMs: 2 });
    assert.deepEqual(second.ready, [{ wrong: 'cloudflow', right: 'Claude Code' }]);
    assert.deepEqual(listCorrections(file).map((item) => [item.pending, item.promoted]), [[true, false]]);
    const pair = { wrong: 'cloudflow', right: 'Claude Code' };
    const rule = confirmCorrection({ correctionsPath: file, pair, dictionaryText: 'Vercel <= vessel' });
    assert.deepEqual(rule, { text: 'Vercel <= vessel\nClaude Code <= cloudflow', added: true });
    assert.deepEqual(listCorrections(file).map((item) => [item.pending, item.promoted]), [[false, true]]);
  });
});

test('confirming does nothing when the dictionary already maps that spelling, and ignoring removes the pending item', () => {
  withStore((file) => {
    const edit = (finalText: string, correctedText: string, nowMs: number) =>
      submitCorrection({ correctionsPath: file, finalText, correctedText, dictionaryText: '', nowMs });
    edit('這個 pump 很好', '這個 prompt 很好', 1);
    edit('那個 pump 不錯', '那個 prompt 不錯', 2);
    const pair = { wrong: 'pump', right: 'prompt' };
    const blocked = confirmCorrection({ correctionsPath: file, pair, dictionaryText: 'Pomp <= pump' });
    assert.deepEqual([blocked.added, listCorrections(file)[0].promoted], [false, false]);
    assert.deepEqual(forgetCorrection(file, pair), []);
  });
});

test('saving the same edit again, or refining it, does not count the correction twice', () => {
  withStore((file) => {
    const base = { correctionsPath: file, finalText: '這個 pump 的 token 太多', dictionaryText: '' };
    const once = submitCorrection({ ...base, correctedText: '這個 prompt 的 token 太多', nowMs: 1 });
    assert.equal(once.pairs.length, 1);
    const again = submitCorrection({ ...base, correctedText: '這個 prompt 的 token 太多', previousCorrectedText: '這個 prompt 的 token 太多', nowMs: 2 });
    assert.deepEqual([again.pairs.length, again.ready.length], [0, 0]);
    const refined = submitCorrection({ ...base, correctedText: '這個 prompt 的 token 數太多', previousCorrectedText: '這個 prompt 的 token 太多', nowMs: 3 });
    assert.deepEqual([refined.pairs.length, refined.ready.length], [0, 0]);
    assert.equal(listCorrections(file)[0].count, 1);
  });
});

test('a conflicting existing rule is reported, not overwritten', () => {
  withStore((file) => {
    const dictionaryText = 'Pomp <= pump';
    const edit = (finalText: string, correctedText: string, nowMs: number) =>
      submitCorrection({ correctionsPath: file, finalText, correctedText, dictionaryText, nowMs });
    edit('這個 pump 很好', '這個 prompt 很好', 1);
    const result = edit('那個 pump 不錯', '那個 prompt 不錯', 2);
    assert.deepEqual(result.skipped, [{ wrong: 'pump', right: 'prompt', reason: 'conflict' }]);
    assert.equal(result.ready.length, 0);
  });
});
