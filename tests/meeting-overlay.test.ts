import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMeetingOverlayRows, MEETING_HISTORY_ROWS } from '../src/meeting-overlay.js';
import type { MeetingCaptionRecord } from '../src/meeting-state.js';

function entry(id: string, sourceText: string, translatedText: string, source: 'microphone' | 'system' = 'system'): MeetingCaptionRecord {
  return { id, turnId: id, sourceText, translatedText, source, startedAtMs: Number(id.replace(/\D/g, '')) || 0, isFinal: true };
}

const label = (record: MeetingCaptionRecord) => (record.source === 'system' ? '遠端' : '我方');

test('shows source and translation by default and keeps the speaker label', () => {
  const rows = buildMeetingOverlayRows([entry('s1', 'Hello', '你好')], null, { content: 'both', translationEnabled: true, speakerLabelFor: label });
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [rows[0].sourceText, rows[0].translatedText, rows[0].showSource, rows[0].speakerLabel],
    ['Hello', '你好', true, '遠端'],
  );
});

test('translation-only hides the source but falls back to it while the translation is missing', () => {
  const rows = buildMeetingOverlayRows(
    [entry('s1', 'Hello', '你好'), entry('s2', 'Next point', '')],
    null,
    { content: 'translation-only', translationEnabled: true, speakerLabelFor: label },
  );
  assert.equal(rows[0].showSource, false);
  assert.equal(rows[1].showSource, true);
  assert.equal(rows[1].pendingTranslation, true);
  assert.equal(rows[0].pendingTranslation, false);
});

test('a partial caption is appended as a source-only row and clears the pending flag', () => {
  const partial: MeetingCaptionRecord = { id: 'p1', sourceText: ' still talking ', source: 'microphone', startedAtMs: 9, isFinal: false };
  const rows = buildMeetingOverlayRows([entry('s1', 'Hello', '')], partial, { content: 'both', translationEnabled: true, speakerLabelFor: label });
  assert.equal(rows.length, 2);
  assert.equal(rows[1].partial, true);
  assert.equal(rows[1].sourceText, 'still talking');
  assert.equal(rows[0].pendingTranslation, false);
});

test('translation disabled never shows translation or a pending hint', () => {
  const rows = buildMeetingOverlayRows([entry('s1', 'Hello', 'ignored')], null, { content: 'translation-only', translationEnabled: false, speakerLabelFor: label });
  assert.equal(rows[0].translatedText, '');
  assert.equal(rows[0].showSource, true);
  assert.equal(rows[0].pendingTranslation, false);
});

test('only the most recent rows are kept', () => {
  const entries = Array.from({ length: 10 }, (_, i) => entry(`s${i + 1}`, `line ${i + 1}`, ''));
  const rows = buildMeetingOverlayRows(entries, null, { content: 'both', translationEnabled: false, speakerLabelFor: label, maxRows: 3 });
  assert.deepEqual(rows.map((row) => row.sourceText), ['line 8', 'line 9', 'line 10']);
});

test('a long monologue becomes one row per segment and names the speaker once', () => {
  const monologue = ['s1', 's2', 's3'].map((id, i): MeetingCaptionRecord => ({
    id, turnId: 'same-turn', sourceText: `第${i + 1}句。`, translatedText: '', source: 'system', startedAtMs: i * 2000, endedAtMs: i * 2000 + 1500, isFinal: true,
  }));
  const rows = buildMeetingOverlayRows(monologue, null, { content: 'both', translationEnabled: false, speakerLabelFor: label });
  assert.deepEqual(rows.map((row) => [row.sourceText, row.showSpeaker]), [['第1句。', true], ['第2句。', false], ['第3句。', false]]);
});

test('a partial line of the same speaker continues the run, a new speaker gets a chip', () => {
  const finished: MeetingCaptionRecord = { id: 's1', turnId: 't1', sourceText: '好。', translatedText: '', source: 'system', startedAtMs: 0, endedAtMs: 1000, isFinal: true };
  const same: MeetingCaptionRecord = { id: 'p1', sourceText: '接著', source: 'system', startedAtMs: 1500, isFinal: false };
  const other: MeetingCaptionRecord = { id: 'p2', sourceText: '我補充', source: 'microphone', startedAtMs: 1500, isFinal: false };
  const options = { content: 'both' as const, translationEnabled: false, speakerLabelFor: label };
  assert.equal(buildMeetingOverlayRows([finished], same, options)[1].showSpeaker, false);
  assert.equal(buildMeetingOverlayRows([finished], other, options)[1].showSpeaker, true);
});

test('by default the whole history is kept for scrolling back, up to the cap', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => entry(`s${i + 1}`, `line ${i + 1}`, ''));
  const options = { content: 'both' as const, translationEnabled: false, speakerLabelFor: label };
  assert.equal(buildMeetingOverlayRows(many(40), null, options).length, 40);
  const capped = buildMeetingOverlayRows(many(MEETING_HISTORY_ROWS + 20), null, options);
  assert.equal(capped.length, MEETING_HISTORY_ROWS);
  assert.equal(capped[capped.length - 1].sourceText, `line ${MEETING_HISTORY_ROWS + 20}`);
});

test('two live sources are both shown as dimmed partial rows, in the order given', () => {
  const rows = buildMeetingOverlayRows([entry('seg-1', '好的', '')], [
    { id: 'p2', source: 'microphone', sourceText: 'ok sure', startedAtMs: 20, isFinal: false },
    { id: 'p1', source: 'system', sourceText: '接下來我們討論', startedAtMs: 10, isFinal: false },
  ], { content: 'both', translationEnabled: false, speakerLabelFor: label });
  assert.deepEqual(rows.map((row) => [row.partial, row.sourceText]), [[false, '好的'], [true, 'ok sure'], [true, '接下來我們討論']]);
});
